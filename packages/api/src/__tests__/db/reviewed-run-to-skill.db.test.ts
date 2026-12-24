/**
 * MAL-12 (BRA-502) — the whole path to a signed skill source, with its switches on (JOB_STATE_DUAL_WRITE and
 * PLAYBOOK_CAPTURE), on real PostgreSQL and Redis: a job is created and started over the API, the REAL runner carries it
 * out and writes the receipt, a second person approves the delivery, the owner saves the playbook, and the platform signs.
 *
 * Synthetic: users and workspace are seeded, push, handoff and rate limits are stubbed, the queue hands its job to the runner in this process, the agent loop is scripted (no
 * model is called) but its tool call goes through the real tool executor, and the signing key is made here.
 * It also reads every address that `braavo skills from-run` reads; the CLI's own test holds the other half.
 */
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();
type QueueJob = { runId: string; tenantId: string };
const h = vi.hoisted(() => ({ processor: null as null | ((job: unknown) => Promise<void>), queued: [] as unknown[] }));
const loop = vi.hoisted(() => vi.fn());
vi.mock("../../lib/queue", () => ({
  runQueue: { add: async (_name: string, data: unknown) => { h.queued.push(data); return { id: "synthetic" }; } },
  scheduleQueue: { add: vi.fn() },
  createWorker: (_queue: string, p: (job: unknown) => Promise<void>) => { h.processor = p; return { close: async () => undefined }; },
  closeWorkers: async () => undefined,
}));
vi.mock("../../modules/agent/claude", async (original) => ({
  ...(await original<typeof import("../../modules/agent/claude")>()), runAgentLoop: (...a: unknown[]) => loop(...a),
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }));

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("a run started over the API becomes a playbook with a signed provenance", async () => {
  const jwtKey = randomUUID();
  const { privateKey } = generateKeyPairSync("ed25519");
  vi.stubEnv("JWT_SECRET", jwtKey);
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
  vi.stubEnv("PLAYBOOK_CAPTURE", "true");
  vi.stubEnv("SKILL_REGISTRY_PRIVATE_KEY", privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  const http = globalThis.fetch;
  vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });

  const { runRouter } = await import("../../modules/run/router");
  const { pipelineRouter } = await import("../../modules/pipeline/router");
  const { companyRouter } = await import("../../modules/company/router");
  const { templatesRouter } = await import("../../modules/templates/templates.router");
  const { errorHandler } = await import("../../middleware/error");
  const { executeTool } = await import("../../modules/agent/tool-executor");
  const { runWithoutTenant } = await import("../../lib/tenant-context");
  const { publicKeyB64, verifyCanonical } = await import("../../modules/skills-registry/signing");
  const { redis } = await import("../../lib/redis");
  (await import("../../modules/pipeline/runner")).initPipelineRunner();

  const db = makeClient();
  const app = express();
  app.use(express.json());
  app.use("/api/v1/runs", runRouter);
  app.use("/api/v1/pipelines", pipelineRouter);
  app.use("/api/v1/companies", companyRouter);
  app.use("/api/v1/marketplace/templates", templatesRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    const { tenantId, companyId } = await seedTenant(db, "whole-path");
    tenants.push(tenantId);
    const owner = randomUUID(), reviewer = randomUUID();
    for (const id of [owner, reviewer]) {
      await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid`, role: "ADMIN" } });
      await db.companyMember.create({ data: { userId: id, tenantId, companyId } });
    }
    const token = (userId: string) => jwt.sign({ userId, tenantId, role: "ADMIN" }, jwtKey);
    const call = async (actor: string, method: string, path: string, body?: unknown) => {
      const r = await http(url + path, {
        method, ...(body ? { body: JSON.stringify(body) } : {}),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token(actor)}` },
      });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    loop.mockImplementation(async ({ govContext }: { govContext: never }) => {
      const used = await executeTool("crm_search_contacts", { query: "synthetic" }, govContext);
      expect(used.status).toBe("COMPLETED");
      return { finalContent: "Two contacts need a call.", turns: [], totalInputTokens: 10, totalOutputTokens: 5, totalCostUsd: 0, totalToolCalls: 1, provider: "ANTHROPIC", model: "synthetic" };
    });

    // 1. The owner creates the agent and the job, and starts it.
    const agent = await call(owner, "POST", `/companies/${companyId}/agents`, { name: "Clerk", role: "clerk", systemPrompt: "synthetic", tools: ["crm_search_contacts"] });
    expect(agent.status, JSON.stringify(agent.body)).toBe(201);
    await db.agent.update({ where: { id: agent.body.id }, data: { autonomy: "AUTONOMOUS" } });
    const job = await call(owner, "POST", "/pipelines", {
      companyId, name: "Weekly contacts", trigger: "MANUAL",
      steps: [{ name: "Find contacts", agentRole: "clerk", order: 0, config: { prompt: "List the contacts that need a call." } }],
    });
    expect(job.status, JSON.stringify(job.body)).toBe(201);
    const started = await call(owner, "POST", `/pipelines/${job.body.id}/run`, { input: { task: "synthetic" }, budget: { maxSteps: 3 } });
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    const [queued] = h.queued as QueueJob[];
    const runId = queued!.runId;

    // 2. Too early for everything that follows.
    const early = (await call(owner, "POST", "/marketplace/templates/playbooks/from-run", { runId })).status;
    expect([400, 409]).toContain(early);

    // 3. The runner carries it out and writes the receipt.
    await runWithoutTenant("test", () => h.processor!({ id: "synthetic", data: queued, attemptsMade: 0, attemptsStarted: 1 }));
    const run = await call(owner, "GET", `/runs/${runId}`);
    expect(run.body).toMatchObject({ status: "COMPLETED", state: "COMPLETED", trigger: "manual", ownerUserId: owner });
    expect(run.body.steps[0].toolCalls).toMatchObject([{ toolName: "crm_search_contacts", status: "COMPLETED" }]);
    const evidence = await call(owner, "GET", `/runs/${runId}/evidence`);
    expect(evidence.body).toMatchObject({ runId, truncated: false, receipt: { outcome: "COMPLETED" } });

    // 4. Another person approves the delivery, the owner saves the playbook.
    const approved = await call(reviewer, "POST", `/runs/${runId}/delivery/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    // The receipt has no diff, test or pull request, so the result stays UNVERIFIED. That is enough only while every tool
    // the agent has is known not to touch code; each of these facts alone refuses.
    expect(run.body.resultStatus).toBe("UNVERIFIED");
    // Other test files write to the same database, so the save can lose a serializable race; the answer says to try again.
    const save = async (runId: string) => {
      for (let left = 10; ; left--) {
        const r = await call(owner, "POST", "/marketplace/templates/playbooks/from-run", { runId });
        if (!left || r.body.error !== "The run changed while saving. Try again.") return r;
      }
    };
    const refusedWhile = async (change: () => Promise<unknown>, undo: () => Promise<unknown>) => {
      await change();
      expect(await save(runId)).toMatchObject({ status: 409, body: { error: "Only a successfully completed run can become a playbook" } });
      await undo();
    };
    const step = await db.runStep.findFirstOrThrow({ where: { runId } });
    const { updatedAt } = await db.agent.findUniqueOrThrow({ where: { id: agent.body.id } });
    const bind = (tools: string[]) => () => db.agent.update({ where: { id: agent.body.id }, data: { tools, updatedAt } });
    await refusedWhile(bind(["crm_search_contacts", "create_pull_request"]), bind(["crm_search_contacts"]));
    await refusedWhile(bind(["mcp_p_abc_github_git_commit"]), bind(["crm_search_contacts"]));
    for (const toolName of ["run_tests", "git_commit", "mcp_p_abc_notes_read"]) {
      let id = "";
      await refusedWhile(async () => { ({ id } = await db.toolCall.create({ data: { runStepId: step.id, toolName, status: "FAILED" } })); },
        () => db.toolCall.delete({ where: { id } }));
    }
    await refusedWhile(() => db.runStep.update({ where: { id: step.id }, data: { agentId: null } }), () => db.runStep.update({ where: { id: step.id }, data: { agentId: agent.body.id } }));
    // The work was done where the server records no tool call: on an enrolled computer, or in the local claude program.
    for (const output of [{ executor: { effectId: "synthetic", computer: "synthetic" } }, { content: "Done.", turns: 1 }]) {
      await refusedWhile(() => db.runStep.update({ where: { id: step.id }, data: { output } }), () => db.runStep.update({ where: { id: step.id }, data: { output: step.output as object } }));
    }
    const saved = await save(runId);
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const book = saved.body.pipelineId as string;

    // 5. The platform signs what happened.
    const signed = await call(owner, "GET", `/marketplace/templates/playbooks/${book}/provenance`);
    expect(signed.status, JSON.stringify(signed.body)).toBe(200);
    expect(verifyCanonical(signed.body.statement, signed.body.signature, publicKeyB64(privateKey))).toBe(true);
    const after = await call(owner, "GET", `/runs/${runId}/evidence`);
    expect(JSON.parse(signed.body.statement)).toMatchObject({
      run: { id: runId, resultStatus: "UNVERIFIED" }, review: { reviewer, startedBy: owner, reviewerSetUpAgents: false }, job: { id: job.body.id, createdBy: owner },
      playbook: { id: book, capturedBy: owner },
      evidence: { packHash: after.body.packHash, receiptHash: after.body.receipt.contentHash },
      permissionsUsed: ["crm_search_contacts"],
    });

    // The agent gets a code tool later: the statement is refused with its own code. A handoff by the reviewer counts without an activity row.
    const provenance = () => call(owner, "GET", `/marketplace/templates/playbooks/${book}/provenance`);
    await bind(["create_pull_request"])();
    expect(await provenance()).toMatchObject({ status: 409, body: { code: "no_machine_check" } });
    await bind(["crm_search_contacts"])();
    const handoff = await db.handoffLedger.create({ data: { tenantId, runId, stepIndex: 0, fromProvider: "ANTHROPIC", fromModel: "synthetic", reason: "MANUAL", claimedBy: reviewer } });
    expect(await provenance()).toMatchObject({ status: 409, body: { code: "reviewer_took_part" } });
    await db.handoffLedger.delete({ where: { id: handoff.id } });

    // 6. What the CLI reads beside it says the same.
    const activity = await call(owner, "GET", `/runs/${runId}/activity?limit=100`);
    const actions = activity.body.items.map((e: { action: string; actor?: string }) => `${e.action} ${e.actor}`);
    expect(actions).toContain(`run.start ${owner}`);
    expect(actions).toContain(`run.delivery.approve ${reviewer}`);
    expect((await call(owner, "GET", `/pipelines/${job.body.id}/revisions`)).body).toMatchObject({ revisions: [] });
    const listed = await call(owner, "GET", `/pipelines?companyId=${companyId}`);
    expect((listed.body as unknown as Array<{ id: string }>).map((p) => p.id)).toContain(book);
    expect((await call(owner, "GET", `/pipelines/${book}`)).body.config.playbook.sourceRunId).toBe(runId);

    // 7. The same run after somebody touched it again: no signature any more.
    await db.activityLog.create({ data: { tenantId, actor: owner, action: "run.retry", resource: "run", resourceId: runId } });
    expect(await call(owner, "GET", `/marketplace/templates/playbooks/${book}/provenance`)).toMatchObject({ status: 409, body: { code: "changed_after_review" } });
    // Every signature is on record with the hash of its text.
    const records = await db.activityLog.findMany({ where: { tenantId, action: "playbook.provenance_signed" }, select: { details: true } });
    expect(records).toEqual([{ details: { runId, statementSha256: createHash("sha256").update(signed.body.statement).digest("hex") } }]);

    // 8. EK1-08: the playbook is on the list, the REAL runner replays it within the run's limits, and a start already in the
    // queue is refused when the workspace's settings change before the runner picks it up.
    const books = async () => (await call(owner, "GET", `/marketplace/templates/playbooks?companyId=${companyId}`)).body;
    expect(await books()).toMatchObject({ items: [{ id: book, sourceRunId: runId, imported: false, stepCount: 1, cap: { maxSteps: 3 }, refusal: null }], nextCursor: null });
    const replay = async () => {
      const r = await call(owner, "POST", `/pipelines/${book}/run`, { input: { task: "synthetic" } });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return h.queued.at(-1) as QueueJob;
    };
    const execute = (data: QueueJob) => runWithoutTenant("test", () => h.processor!({ id: "synthetic", data, attemptsMade: 0, attemptsStarted: 1 }));
    const first = await replay();
    expect(first.runId).not.toBe(runId);
    const calls = loop.mock.calls.length;
    await execute(first);
    expect(loop).toHaveBeenCalledTimes(calls + 1);
    expect(await db.run.findUniqueOrThrow({ where: { id: first.runId } })).toMatchObject({ status: "COMPLETED", pipelineId: book, jobBudget: { maxSteps: 3 } });
    // A replay is not a new source.
    expect(await save(first.runId)).toMatchObject({ status: 409, body: { code: "playbook_capture_is_playbook" } });

    const second = await replay();
    const { config } = await db.company.findUniqueOrThrow({ where: { id: companyId }, select: { config: true } });
    await db.company.update({ where: { id: companyId }, data: { config: { ...(config as object), synthetic: "changed" } } });
    await execute(second);
    expect(loop).toHaveBeenCalledTimes(calls + 1);
    expect(await db.run.findUniqueOrThrow({ where: { id: second.runId } })).toMatchObject({ status: "FAILED", error: "Playbook replay refused (playbook_settings_changed)." });
    expect((await books()).items).toMatchObject([{ id: book, refusal: "playbook_settings_changed" }]);
    expect(await call(owner, "POST", `/pipelines/${book}/run`, { input: {} })).toMatchObject({ status: 409, body: { code: "playbook_settings_changed" } });
  } finally {
    server.close();
    await dropTenants(db, tenants);
    await db.$disconnect();
    await redis.quit().catch(() => undefined);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
}, 180_000);
