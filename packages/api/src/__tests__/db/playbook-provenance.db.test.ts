/**
 * MAL-12 (BRA-502) — the signed provenance of a playbook's run on real PostgreSQL, through the real routers.
 * Synthetic data and a signing key made here; the run queue is stubbed, no provider or outbound call.
 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

vi.mock("../../modules/pipeline/runner", () => ({
  enqueueRun: vi.fn(async () => "synthetic"), registerSchedule: vi.fn(), removeSchedule: vi.fn(),
}));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("signs the provenance of an independently reviewed run, and of no other", async () => {
  const jwtKey = randomUUID();
  vi.stubEnv("JWT_SECRET", jwtKey);
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  vi.stubEnv("PLAYBOOK_CAPTURE", "true");
  vi.stubEnv("SKILL_REGISTRY_PRIVATE_KEY", "");
  const http = globalThis.fetch;
  vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
  const { runRouter } = await import("../../modules/run/router");
  const { templatesRouter } = await import("../../modules/templates/templates.router");
  const { errorHandler } = await import("../../middleware/error");
  const { publicKeyB64, verifyCanonical } = await import("../../modules/skills-registry/signing");
  const { redis } = await import("../../lib/redis");
  const db = makeClient();
  const app = express();
  app.use(express.json());
  app.use("/runs", runRouter);
  app.use("/templates", templatesRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const seed = await seedTenant(db, "provenance");
    const peer = await seedTenant(db, "provenance-peer");
    tenants.push(seed.tenantId, peer.tenantId);
    const { tenantId, companyId } = seed;
    const owner = randomUUID(), reviewer = randomUUID(), author = randomUUID(), outsider = randomUUID(), stranger = randomUUID();
    const roles: Record<string, [string, string]> = {
      [owner]: [tenantId, "MEMBER"], [reviewer]: [tenantId, "ADMIN"], [author]: [tenantId, "ADMIN"], [outsider]: [tenantId, "ADMIN"],
      [stranger]: [peer.tenantId, "ADMIN"],
    };
    for (const [id, [t, role]] of Object.entries(roles)) {
      await db.user.create({ data: { id, tenantId: t, email: id + "@example.invalid", role: role as "ADMIN" | "MEMBER" } });
      // The outsider is in the tenant, but not in this workspace.
      if (id !== outsider) await db.companyMember.create({ data: { userId: id, tenantId: t, companyId: t === tenantId ? companyId : peer.companyId } });
    }
    const call = async (method: string, path: string, actor: string, body?: unknown) => {
      const r = await http(url + path, {
        method, ...(body ? { body: JSON.stringify(body) } : {}), headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + jwt.sign({ userId: actor, tenantId: roles[actor]![0], role: roles[actor]![1] }, jwtKey),
        },
      });
      return { status: r.status, headers: r.headers, body: await r.json() as Record<string, any> };
    };
    const provenance = (playbook: string, actor = owner) => call("GET", `/templates/playbooks/${playbook}/provenance`, actor);
    const log = (actor: string, action: string, resource: string, resourceId: string) =>
      db.activityLog.create({ data: { tenantId, actor, action, resource, resourceId } });

    const agent = await db.agent.create({ data: { companyId, name: "Writer", role: "writer", systemPrompt: "synthetic", tools: ["web_search"] } });
    await log(author, "agent.create", "agent", agent.id);
    const steps = [{ name: "Draft", order: 0, agentRole: "writer" }];
    // Other test files write to the same database, so the save can lose a serializable race; the answer says to try again.
    const save = async (runId: string) => {
      for (let left = 10; ; left--) {
        const r = await call("POST", "/templates/playbooks/from-run", owner, { runId });
        if (!left || r.body.error !== "The run changed while saving. Try again.") return r;
      }
    };
    /** One job, one finished run of it, approved and captured over the API. */
    const make = async (o: { creator?: string; approver?: string; before?: (runId: string) => Promise<unknown> } = {}) => {
      const job = await db.pipeline.create({ data: { companyId, name: "Job", trigger: "MANUAL", steps } });
      if (o.creator) await log(o.creator, "pipeline.create", "pipeline", job.id);
      await new Promise((r) => setTimeout(r, 5));
      const run = await db.run.create({ data: {
        pipelineId: job.id, tenantId, workspaceId: companyId, status: "COMPLETED", trigger: "manual", ownerUserId: owner,
        costUsd: 0, completedAt: new Date(), jobBudget: { maxSteps: 3, warnRatio: 0.8 },
      } });
      await log(owner, "run.start", "run", run.id);
      const step = await db.runStep.create({ data: { runId: run.id, agentId: agent.id, stepIndex: 0, name: "Draft", reasoning: "synthetic", status: "COMPLETED" } });
      await db.toolCall.create({ data: { runStepId: step.id, toolName: "web_search", status: "COMPLETED" } });
      await db.toolCall.create({ data: { runStepId: step.id, toolName: "send_email", status: "FAILED" } });
      await db.jobReceipt.create({ data: { runId: run.id, tenantId, outcome: "COMPLETED", evidence: [], approvalIds: [], contentHash: "a".repeat(64) } });
      await o.before?.(run.id);
      expect((await call("POST", `/runs/${run.id}/delivery/approve`, o.approver ?? reviewer)).status).toBe(200);
      const saved = await save(run.id);
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      return { job: job.id, run: run.id, step: step.id, book: saved.body.pipelineId as string };
    };

    const good = await make({ creator: author });
    // Allowed, but this platform has no key: nothing unsigned leaves it.
    expect(await provenance(good.book)).toMatchObject({ status: 503, body: { code: "signing_unavailable" } });
    // A refusal does not depend on the key.
    const own = await make({ approver: owner });
    expect(await provenance(own.book)).toMatchObject({ status: 409, body: { code: "self_review" } });

    const { privateKey } = generateKeyPairSync("ed25519");
    vi.stubEnv("SKILL_REGISTRY_PRIVATE_KEY", privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    const signed = await provenance(good.book);
    expect(signed.status).toBe(200);
    expect(signed.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(signed.body).sort()).toEqual(["signature", "statement"]);
    expect(verifyCanonical(signed.body.statement, signed.body.signature, publicKeyB64(privateKey))).toBe(true);
    const statement = JSON.parse(signed.body.statement);
    const evidence = await call("GET", `/runs/${good.run}/evidence`, owner);
    const approval = await db.activityLog.findFirstOrThrow({ where: { tenantId, action: "run.delivery.approve", resourceId: good.run } });
    expect(statement).toMatchObject({
      contract: "braavo.run-provenance.v1",
      run: { id: good.run, commits: [] },
      review: { reviewer, startedBy: owner, activityId: approval.id, reviewerSetUpAgents: false },
      job: { id: good.job, createdBy: author },
      playbook: { id: good.book, capturedBy: owner },
      evidence: { packHash: evidence.body.packHash, receiptHash: "a".repeat(64) },
      permissionsUsed: ["web_search"],
    });
    // Every signature is on record, and asking again still works.
    expect(await db.activityLog.count({ where: { tenantId, action: "playbook.provenance_signed", resourceId: good.book, actor: owner } })).toBe(1);
    expect((await provenance(good.book, reviewer)).status).toBe(200);

    // BRA-474 ONY-06 e: a site permission question of the run is no gate of it, a real approval beside it is.
    const siteAsked = await make({ creator: author, before: (runId) => db.approval.createMany({ data: (["REJECTED", "PENDING"] as const).map((status) => ({
      runId, tenantId, type: "INPUT" as const, status, description: "Site permission", metadata: { toolName: "browser.read", scopedPermissionQuestion: {} } })) }) });
    expect((await provenance(siteAsked.book)).status).toBe(200);
    await db.approval.create({ data: { runId: siteAsked.run, tenantId, type: "INPUT", status: "PENDING", description: "Synthetic", metadata: { toolName: "ask_user" } } });
    expect(await provenance(siteAsked.book)).toMatchObject({ status: 409, body: { code: "approvals_open" } });

    // Who may ask, and for what.
    expect((await provenance(good.book, stranger)).status).toBe(404);
    expect((await provenance(good.book, outsider)).status).toBe(404);
    expect((await provenance(good.job)).status).toBe(404); // an ordinary job
    expect((await provenance(randomUUID())).status).toBe(404);
    expect((await http(`${url}/templates/playbooks/${good.book}/provenance`)).status).toBe(401);
    vi.stubEnv("PLAYBOOK_CAPTURE", "false");
    expect((await provenance(good.book)).status).toBe(404);
    vi.stubEnv("PLAYBOOK_CAPTURE", "true");

    // The reviewer took part, wrote the job, or is not the only one to have touched the run.
    const refused = async (book: string, code: string) => expect(await provenance(book)).toMatchObject({ status: 409, body: { code } });
    await refused((await make({ before: (run) => log(reviewer, "run.steer", "run", run) })).book, "reviewer_took_part");
    await refused((await make({ creator: reviewer })).book, "reviewer_edited_job");
    // Any action on the job counts unless it is known to be harmless.
    const touched = await make({ creator: author });
    await log(reviewer, "pipeline.schedule.pause", "pipeline", touched.job);
    expect((await provenance(touched.book)).status).toBe(200);
    await log(reviewer, "webhook.template.install", "pipeline", touched.job);
    await refused(touched.book, "reviewer_edited_job");
    // The real routes: a question about the finished run is no work on it, and a pause is on record.
    const talk = async (run: string, actor: string) => expect((await call("POST", `/runs/${run}/chat`, actor, { content: "Where is the source?" })).status).toBeLessThan(300);
    const asked = await make({ creator: author, before: (run) => talk(run, reviewer) });
    await talk(asked.run, owner);
    expect((await provenance(asked.book)).status).toBe(200);
    const seen = (await call("GET", `/runs/${asked.run}/activity`, owner)).body.items as Array<{ action: string; queued?: boolean }>;
    expect(seen.filter((e) => e.action === "run.chat.send").map((e) => e.queued)).toEqual([false, false]);
    const live = await db.run.create({ data: { pipelineId: good.job, tenantId, workspaceId: companyId, status: "RUNNING", trigger: "manual", ownerUserId: owner } });
    expect((await call("POST", `/runs/${live.id}/pause`, reviewer)).status).toBe(200);
    expect(await db.activityLog.count({ where: { tenantId, action: "run.pause", resourceId: live.id, actor: reviewer } })).toBe(1);
    await refused((await make({ before: (run) => log(owner, "run.owner.assign", "run", run) })).book, "start_unproven");
    const rerun = await make();
    await log(owner, "run_step.rerun", "run_step", rerun.step);
    await refused(rerun.book, "changed_after_review");
    const noReceipt = await make();
    await db.jobReceipt.deleteMany({ where: { runId: noReceipt.run } });
    await refused(noReceipt.book, "no_receipt");

    // More different tools than the limit: refused, never signed for a part of them.
    const useTools = (step: string, from: number, to: number) => db.toolCall.createMany({ data: Array.from({ length: to - from }, (_, i) => (
      { runStepId: step, toolName: `tool_${String(from + i).padStart(3, "0")}`, status: "COMPLETED" as const })) });
    const many = await make({ creator: author });
    await useTools(many.step, 0, 199); // 200 with web_search
    const all = await provenance(many.book);
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    const listed = JSON.parse(all.body.statement).permissionsUsed as string[];
    expect(listed).toHaveLength(200);
    expect(listed).toEqual([...listed].sort());
    await useTools(many.step, 199, 200);
    await refused(many.book, "too_large");

    // The same marker typed into another pipeline, or steps edited behind the guard.
    const { config } = await db.pipeline.findUniqueOrThrow({ where: { id: good.book } });
    const typed = await db.pipeline.create({ data: { companyId, name: "Typed", trigger: "MANUAL", steps, config: config as object } });
    await refused(typed.id, "playbook_not_captured");
    await db.pipeline.update({ where: { id: good.book }, data: { steps: [{ name: "Other", order: 0, agentRole: "writer" }] } });
    await refused(good.book, "playbook_changed");

    // A reviewer who set up the agent: said, not refused.
    const unknownCreator = await make();
    const setUp = async () => JSON.parse((await provenance(unknownCreator.book)).body.statement).review.reviewerSetUpAgents;
    await log(reviewer, "agent_version.list", "agent", agent.id);
    expect(await setUp()).toBe(false);
    await db.activityLog.deleteMany({ where: { tenantId, action: "agent.create" } });
    expect(await setUp()).toBeNull(); // nobody is on record as the one who made the agent
    await log(reviewer, "ab_test.promote_winner", "agent", agent.id);
    const told = await provenance(unknownCreator.book);
    expect(told.status).toBe(200);
    expect(JSON.parse(told.body.statement)).toMatchObject({ job: { createdBy: null }, review: { reviewerSetUpAgents: true } });
  } finally {
    server.close();
    await dropTenants(db, tenants);
    await db.$disconnect();
    await redis.quit().catch(() => undefined);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
}, 120_000);
