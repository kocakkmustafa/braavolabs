/**
 * EK1-08 (BRA-445) — playbook capture and replay limit on real PostgreSQL, through the real routers.
 * Synthetic data only; the run queue is stubbed, no provider or outbound call.
 */
import { randomUUID } from "node:crypto";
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
const executeStep = vi.hoisted(() => vi.fn(async () => ({ stepId: "", status: "COMPLETED", costUsd: 0 })));
vi.mock("../../modules/pipeline/executor", async (original) => ({ ...await original<typeof import("../../modules/pipeline/executor")>(), executeStep }));
bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("captures a playbook only from a successful authorized run and holds every replay to its cap", async () => {
  const key = randomUUID();
  vi.stubEnv("JWT_SECRET", key);
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  vi.stubEnv("PLAYBOOK_CAPTURE", "false");
  const http = globalThis.fetch;
  vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
  const { pipelineRouter } = await import("../../modules/pipeline/router");
  const { templatesRouter } = await import("../../modules/templates/templates.router");
  const { webhookTemplateRouter } = await import("../../modules/webhook/router");
  const { getWebhookTemplates } = await import("../../modules/webhook/templates");
  const { runRouter } = await import("../../modules/run/router");
  const { authMiddleware } = await import("../../middleware/auth");
  const { playbookRunGate } = await import("../../modules/templates/playbook");
  const { errorHandler } = await import("../../middleware/error");
  const { redis } = await import("../../lib/redis");
  const db = makeClient();
  const app = express();
  app.use(express.json());
  app.use("/pipelines", pipelineRouter);
  app.use("/templates", templatesRouter);
  app.use("/runs", runRouter);
  app.use("/webhooks", authMiddleware, webhookTemplateRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [], connectors: string[] = [];
  try {
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const seed = await seedTenant(db, "playbook");
    const peer = await seedTenant(db, "playbook-peer");
    tenants.push(seed.tenantId, peer.tenantId);
    const { tenantId, companyId, pipelineId } = seed;
    const owner = randomUUID(), member = randomUUID(), admin = randomUUID(), stranger = randomUUID();
    for (const [id, t, c] of [[owner, tenantId, companyId], [member, tenantId, companyId], [admin, tenantId, companyId], [stranger, peer.tenantId, peer.companyId]]) {
      await db.user.create({ data: { id, tenantId: t, email: id + "@example.invalid", role: id === admin || id === stranger ? "ADMIN" : "MEMBER" } });
      await db.companyMember.create({ data: { userId: id, tenantId: t, companyId: c } });
    }
    const roles: Record<string, [string, string]> = {
      [owner]: [tenantId, "MEMBER"], [member]: [tenantId, "MEMBER"], [admin]: [tenantId, "ADMIN"], [stranger]: [peer.tenantId, "ADMIN"],
    };
    const call = (method: string, path: string, body: unknown, actor = owner) => http(url + path, {
      method, body: JSON.stringify(body), headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + jwt.sign({ userId: actor, tenantId: roles[actor][0], role: roles[actor][1] }, key),
      },
    });
    const get = (path: string, actor = owner) => http(url + path, { headers: {
      Authorization: "Bearer " + jwt.sign({ userId: actor, tenantId: roles[actor][0], role: roles[actor][1] }, key),
    } });
    type Item = { id: string; companyId: string; sourceRunId: string | null; imported: boolean; stepCount: number; cap: object | null; refusal: string | null };
    const list = async (query = "", actor = owner) => {
      const r = await get("/templates/playbooks" + query, actor);
      expect(r.status).toBe(200);
      return await r.json() as { items: Item[]; nextCursor: string | null };
    };
    const code = async (r: Response) => [r.status, (await r.json() as { code?: string }).code];
    const post = (path: string, body: unknown, actor = owner) => call("POST", path, body, actor);
    // Other test files write to the same database, so the save can lose a serializable race; the answer says to try again.
    const capture = async (runId: string, actor = owner) => {
      for (let left = 10; ; left--) {
        const r = await post("/templates/playbooks/from-run", { runId }, actor);
        if (!left || (await r.clone().json() as { error?: string }).error !== "The run changed while saving. Try again.") return r;
      }
    };

    const slug = "pb-" + randomUUID();
    const tools = ["read_file", `mcp_${slug}_search`];
    const agent = await db.agent.create({ data: { companyId, name: "Writer", role: "writer", systemPrompt: "synthetic", tools } });
    const steps = [{ name: "Draft", order: 0, agentRole: "writer", config: { prompt: "Write the first draft." } }, { name: "Check", order: 1, agentRole: "writer" }];
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps } });
    await new Promise((r) => setTimeout(r, 5));

    type RunOpts = { status?: "COMPLETED" | "FAILED"; stepStatus?: "COMPLETED" | "FAILED"; approval?: "APPROVED" | "REJECTED" | "PENDING";
      legMs?: number | null; delivered?: boolean; ownerUserId?: string | null; costUsd?: number; jobBudget?: object | null };
    const makeRun = async (o: RunOpts = {}) => {
      const run = await db.run.create({ data: {
        pipelineId, tenantId, workspaceId: companyId, status: o.status ?? "COMPLETED", trigger: "manual",
        ownerUserId: o.ownerUserId === undefined ? owner : o.ownerUserId,
        costUsd: o.costUsd ?? 0.5,
        ...(o.legMs == null ? {} : { startedAt: new Date(Date.now() - o.legMs), completedAt: new Date() }),
        ...(o.jobBudget === null ? {} : { jobBudget: o.jobBudget ?? { maxUsd: 1, maxSteps: 5, warnRatio: 0.8 } }),
        ...(o.delivered === false ? {} : { deliveryApprovedAt: new Date(), deliveryApprovedById: owner }),
      } });
      for (const [i, s] of steps.entries()) {
        await db.runStep.create({ data: { runId: run.id, agentId: agent.id, stepIndex: i, name: s.name, reasoning: "synthetic",
          status: i === 1 ? (o.stepStatus ?? "COMPLETED") : "COMPLETED", promptTokens: 10, completionTokens: 5 } });
      }
      await db.approval.create({ data: { runId: run.id, description: "synthetic", status: o.approval ?? "APPROVED" } });
      return run.id;
    };

    let good = await makeRun();
    // Flag off: the capture route does not exist.
    expect((await capture(good)).status).toBe(404);
    // The list address is still a template lookup by slug, also for a caller without a session.
    for (const r of [await get("/templates/playbooks"), await http(url + "/templates/playbooks")]) {
      expect(r.status).toBe(404);
      expect(await r.json()).toMatchObject({ error: "Template not found" });
    }
    vi.stubEnv("PLAYBOOK_CAPTURE", "true");

    // Not authorized or not successful: refused, nothing created.
    const before = await db.pipeline.count({ where: { companyId } });
    expect((await capture(good, stranger)).status).toBe(404); // other tenant
    expect((await capture(good, member)).status).toBe(403); // member, not owner
    expect((await capture(await makeRun({ status: "FAILED" }))).status).toBe(409);
    expect((await capture(await makeRun({ stepStatus: "FAILED" }))).status).toBe(409);
    expect((await capture(await makeRun({ approval: "REJECTED" }))).status).toBe(409);
    expect((await capture(await makeRun({ approval: "PENDING" }))).status).toBe(409);
    expect((await capture(await makeRun({ delivered: false }))).status).toBe(409);
    expect((await capture(await makeRun({ ownerUserId: null }), admin)).status).toBe(409);
    expect((await capture(await makeRun({ costUsd: 2 }))).status).toBe(409); // over its own maxUsd
    const webhookRun = await makeRun();
    await db.run.update({ where: { id: webhookRun }, data: { trigger: "webhook:orders" } }); // owner assigned later
    const notManual = await capture(webhookRun, admin);
    expect(notManual.status).toBe(409);
    expect((await notManual.json() as { error?: string }).error ?? "").toMatch(/started by a person/);
    expect((await capture(await makeRun({ jobBudget: { maxUsd: "x" } }))).status).toBe(409); // malformed budget
    const timed = { maxUsd: 1, timeoutMs: 60_000 };
    expect(await code(await capture(await makeRun({ jobBudget: timed, legMs: 61_000 })))).toEqual([409, "playbook_capture_over_limits"]);
    expect(await code(await capture(await makeRun({ jobBudget: timed })))).toEqual([409, "playbook_capture_over_limits"]); // times missing
    expect((await post("/templates/playbooks/from-run", { runId: good, extra: 1 })).status).toBe(400);
    expect(await db.pipeline.count({ where: { companyId } })).toBe(before);

    // BRA-474 ONY-06 e: a site permission question of the run is no gate of it, however it ended; a real one beside it is.
    const siteQuestion = (runId: string, status: "REJECTED" | "PENDING") => db.approval.create({ data: { runId, tenantId, type: "INPUT",
      status, description: "Site permission", metadata: { toolName: "browser.read", scopedPermissionQuestion: {} } } });
    for (const status of ["REJECTED", "PENDING"] as const) {
      const blocked = await makeRun({ approval: status });
      await siteQuestion(blocked, "REJECTED");
      expect((await capture(blocked)).status).toBe(409);
      const input = await makeRun();
      await db.approval.create({ data: { runId: input, tenantId, type: "INPUT", status, description: "synthetic", metadata: { toolName: "ask_user" } } });
      expect((await capture(input)).status).toBe(409);
    }
    expect(await db.pipeline.count({ where: { companyId } })).toBe(before);
    const asked = await makeRun();
    await siteQuestion(asked, "REJECTED");
    await siteQuestion(asked, "PENDING");
    expect((await capture(asked)).status).toBe(201);

    // Successful, authorized run: captured by the owner.
    const created = await capture(good);
    expect(created.status).toBe(201);
    let pb = await created.json() as { pipelineId: string; cap: Record<string, number>; capSource: Record<string, string> };
    expect(pb.cap).toEqual({ maxUsd: 1, maxSteps: 5, warnRatio: 0.8 });
    expect(pb.capSource).toEqual({ maxUsd: "inherited", maxSteps: "inherited" });
    const row = await db.pipeline.findUniqueOrThrow({ where: { id: pb.pipelineId } });
    expect(row).toMatchObject({ companyId, trigger: "MANUAL", enabled: false, schedule: null, steps });
    expect(await db.activityLog.count({ where: { tenantId, action: "playbook.capture", resourceId: pb.pipelineId } })).toBe(1);
    expect((await capture(good)).status).toBe(409); // once per run
    expect((await capture(good, admin)).status).toBe(409);

    // An admin may capture another owner's run; a run with no budget inherits the observed step count.
    const noBudget = await capture(await makeRun({ jobBudget: null }), admin);
    expect(noBudget.status).toBe(201);
    expect((await noBudget.json() as { cap: object }).cap).toEqual({ maxSteps: 2, maxUsd: 0.5, warnRatio: 0.8 });

    const inTime = await capture(await makeRun({ jobBudget: timed, legMs: 59_000 }));
    expect(inTime.status).toBe(201);
    expect((await inTime.json() as { cap: object }).cap).toEqual({ maxUsd: 1, maxSteps: 2, timeoutMs: 60_000, warnRatio: 0.8 });

    // The list: every playbook of the caller's workspaces and nothing else, in pages, newest first.
    const all = await list();
    expect(all.nextCursor).toBeNull();
    expect(all.items).toHaveLength(4);
    expect(all.items.every((i) => i.companyId === companyId && i.refusal === null && !i.imported && i.stepCount === 2)).toBe(true);
    const paged: string[] = [];
    for (let cursor: string | null = ""; cursor !== null;) {
      const page: Awaited<ReturnType<typeof list>> = await list("?limit=3" + (cursor && "&cursor=" + cursor));
      paged.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
    }
    expect(paged).toEqual(all.items.map((i) => i.id));
    expect((await list("?runId=" + good)).items).toMatchObject([{ id: pb.pipelineId, sourceRunId: good, cap: pb.cap }]);
    expect((await list("?runId=" + randomUUID())).items).toEqual([]);
    expect((await list("?companyId=" + companyId)).items).toHaveLength(4);
    expect((await list("?companyId=" + peer.companyId)).items).toEqual([]);
    expect((await list("", stranger)).items).toEqual([]);
    expect((await http(url + "/templates/playbooks")).status).toBe(401);
    for (const bad of ["?limit=0", "?limit=101", "?cursor=x", "?other=1", "?limit=1&limit=2"]) expect((await get("/templates/playbooks" + bad)).status).toBe(400);

    // A webhook template is refused up front and leaves the playbook as it was.
    const hook = getWebhookTemplates()[0].id;
    expect((await post("/webhooks/templates/" + hook + "/install", { companyId, pipelineId: pb.pipelineId })).status).toBe(409);
    expect(await db.pipeline.findUniqueOrThrow({ where: { id: pb.pipelineId } })).toEqual(row);

    // Replay limit.
    let replay = "/pipelines/" + pb.pipelineId + "/run";
    const runsOf = () => db.run.count({ where: { pipelineId: pb.pipelineId } });
    const r1 = await post(replay, {});
    expect(r1.status).toBe(201);
    const { id: r1Id } = await r1.json() as { id: string };
    expect((await db.run.findUniqueOrThrow({ where: { id: r1Id } })).jobBudget).toEqual({ maxUsd: 1, maxSteps: 5, warnRatio: 0.8 });
    const r2 = await post(replay, { budget: { maxUsd: 0.25, maxTokens: 100 } }, member);
    expect(r2.status).toBe(201);
    const { id: r2Id } = await r2.json() as { id: string };
    expect((await db.run.findUniqueOrThrow({ where: { id: r2Id } })).jobBudget).toEqual({ maxUsd: 0.25, maxSteps: 5, maxTokens: 100, warnRatio: 0.8 });
    for (const budget of [{ maxUsd: 1.01 }, { maxSteps: 6 }]) {
      const over = await post(replay, { budget });
      expect(over.status).toBe(409);
      expect((await over.json() as { error?: string }).error ?? "").toMatch(/replay limit/);
    }
    expect((await post(replay, {}, stranger)).status).toBe(404);
    expect(await runsOf()).toBe(2);

    // A playbook stays MANUAL and frozen; presentation edits are allowed.
    expect((await call("PATCH", "/pipelines/" + pb.pipelineId, { trigger: "SCHEDULED", schedule: "0 9 * * *" })).status).toBe(409);
    expect((await call("PATCH", "/pipelines/" + pb.pipelineId, { steps: [] })).status).toBe(409);
    expect((await post("/pipelines/" + pb.pipelineId + "/revisions/restore", { index: 0 })).status).toBe(409);
    expect((await call("PATCH", "/pipelines/" + pb.pipelineId, { name: "Renamed playbook" })).status).toBe(200);
    expect((await post(replay, {})).status).toBe(201);

    // The workspace's settings changed: refused until they are back. Its webhook credentials do not count.
    const gate = async () => {
      const run = await db.run.findFirstOrThrow({ where: { pipelineId: pb.pipelineId, jobBudget: { path: ["maxUsd"], equals: 1 } },
        include: { pipeline: { include: { company: { include: { agents: true } } } } } });
      return playbookRunGate(run, tenantId);
    };
    const listed = async () => (await list("?runId=" + good)).items[0].refusal;
    const setConfig = (config: object | string) => db.company.update({ where: { id: companyId }, data: { config } });
    expect(await gate()).toBeNull();
    const { config: original } = await db.company.findUniqueOrThrow({ where: { id: companyId } });
    const blockedAs = async (reason: string) => {
      expect(await code(await post(replay, {}))).toEqual([409, reason]);
      expect(await code(await post("/pipelines/" + pb.pipelineId + "/cost-quote", {}))).toEqual([409, reason]);
      expect(await gate()).toBe(reason);
      expect(await listed()).toBe(reason);
    };
    for (const odd of [{ brand_voice: "loud" }, "text"]) {
      await setConfig(odd);
      await blockedAs("playbook_settings_changed");
    }
    await setConfig({ ...(original as object ?? {}), webhookSecret: randomUUID() });
    expect((await post(replay, {})).status).toBe(201);
    // A run made before the settings moved is no proof of them; one made after is.
    const earlier = await makeRun();
    await setConfig({ ...(original as object ?? {}) });
    expect(await code(await capture(earlier))).toEqual([409, "playbook_capture_settings_changed"]);
    await new Promise((r) => setTimeout(r, 5));

    // The same for what an account may do through a connector tool of these agents.
    // First the connector itself: installed after the capture, so what the agents can reach is not what the run had.
    const beforeInstall = await makeRun();
    const connector = await db.connector.create({ data: { slug, name: "Synthetic", vendor: "synthetic", description: "synthetic", mcpServerUrl: "https://mcp.example.invalid" } });
    connectors.push(connector.id);
    const install = await db.tenantConnector.create({ data: { tenantId, connectorId: connector.id, encryptedCredentials: "synthetic", scopes: ["search"] } });
    await db.activityLog.create({ data: { tenantId, actor: admin, action: "marketplace.install", resource: "tenant_connector", resourceId: install.id, details: { slug } } });
    await blockedAs("playbook_permissions_changed");
    expect(await code(await capture(beforeInstall))).toEqual([409, "playbook_capture_permissions_changed"]);
    await new Promise((r) => setTimeout(r, 5));
    // A run made with the connector is saved, and from here on that playbook is looked at.
    good = await makeRun();
    const withConnector = await capture(good);
    expect(withConnector.status).toBe(201);
    pb = await withConnector.json() as typeof pb;
    replay = "/pipelines/" + pb.pipelineId + "/run";
    expect((await post(replay, {})).status).toBe(201);
    expect(await gate()).toBeNull();
    // Installed again in place with wider scopes or other credentials: the row keeps its id.
    // A refresh that describes the named tool anew may change its approval class: refused. Another tool of the server does not count.
    const other = { name: "other", description: "Other" };
    for (const change of [{ scopes: ["search", "delete"] }, { accountRevision: randomUUID() }, { cachedToolsManifest: [{ name: "search", description: "List" }, other] }]) {
      await db.tenantConnector.update({ where: { id: install.id }, data: change });
      await blockedAs("playbook_permissions_changed");
      await db.tenantConnector.update({ where: { id: install.id }, data: { scopes: install.scopes, accountRevision: install.accountRevision, cachedToolsManifest: [other] } });
      expect(await gate()).toBeNull();
    }
    // The first use writes the audience of an older installation: the same server.
    await db.tenantConnector.update({ where: { id: install.id }, data: { audience: "https://mcp.example.invalid" } });
    expect(await gate()).toBeNull();
    // The same host with another path is another server.
    await db.connector.update({ where: { id: connector.id }, data: { mcpServerUrl: "https://mcp.example.invalid/admin" } });
    await blockedAs("playbook_permissions_changed");
    await db.connector.update({ where: { id: connector.id }, data: { mcpServerUrl: connector.mcpServerUrl } });
    // A connection of the workspace: another account ends the replay, a test of it does not.
    const beforeConnection = await makeRun();
    const connection = await db.integration.create({ data: { companyId, provider: "OPENAI", credentials: randomUUID() } });
    await blockedAs("playbook_permissions_changed");
    expect(await code(await capture(beforeConnection))).toEqual([409, "playbook_capture_permissions_changed"]);
    await db.integration.delete({ where: { id: connection.id } });
    expect(await gate()).toBeNull();

    const beforeGrant = await makeRun();
    const target = { tenantId, accountId: owner, agentId: agent.id, installationId: install.id, toolName: `mcp_${slug}_search` };
    // Another member's binding is that member's own authority: it ends nobody's playbook. The owner's does.
    await db.mcpIssuerOperator.create({ data: { tenantId, id: "operator.alpha", provisionedBy: "dba.one" } });
    const bind = async (accountId: string, restriction: string) => {
      const row = { ...target, accountId, providerAccountRef: "a".repeat(64), sourceRevision: "b".repeat(64), baseline: "require-approval",
        restriction, expiresAt: new Date(Date.now() + 60_000) };
      const grantRef = "CHG-" + randomUUID().slice(0, 8).toUpperCase(), at = new Date();
      const binding = await db.mcpBinding.create({ data: { ...row, grantedBy: "operator.alpha", grantRef, grantedAt: at } });
      await db.mcpBindingGrant.create({ data: { ...row, bindingId: binding.id, action: "issue", operatorId: "operator.alpha", grantRef, recordedAt: at } });
      return binding.id;
    };
    await bind(member, "require-approval");
    expect(await gate()).toBeNull();
    expect((await post(replay, {}, member)).status).toBe(201);
    const ownBinding = await bind(owner, "require-approval");
    await blockedAs("playbook_permissions_changed");
    expect(await code(await capture(beforeGrant))).toEqual([409, "playbook_capture_permissions_changed"]);
    // Issued again with the same limits after the save: the pin holds. With other limits it does not.
    await new Promise((r) => setTimeout(r, 5));
    good = await makeRun();
    pb = await (await capture(good)).json() as typeof pb;
    replay = "/pipelines/" + pb.pipelineId + "/run";
    expect((await post(replay, {})).status).toBe(201);
    await db.mcpBinding.delete({ where: { id: ownBinding } });
    await blockedAs("playbook_permissions_changed");
    const again = await bind(owner, "require-approval");
    expect(await gate()).toBeNull();
    await db.mcpBinding.delete({ where: { id: again } });
    const denied = await bind(owner, "deny");
    await blockedAs("playbook_permissions_changed");
    await db.mcpBinding.delete({ where: { id: denied } });
    await bind(owner, "require-approval");
    expect(await gate()).toBeNull();
    await new Promise((r) => setTimeout(r, 5));
    const beforePreference = await makeRun();
    await db.mcpPreference.create({ data: { ...target, mode: "deny" } });
    await db.activityLog.create({ data: { tenantId, actor: owner, action: "marketplace.tool-preference", resource: "agent", resourceId: agent.id, details: {} } });
    await blockedAs("playbook_permissions_changed");
    expect(await code(await capture(beforePreference))).toEqual([409, "playbook_capture_permissions_changed"]);
    await db.mcpPreference.deleteMany({ where: { tenantId } });
    expect(await gate()).toBeNull();
    expect((await post(replay, {})).status).toBe(201);

    // The limit goes along in a team file: the copy is frozen, starts by hand only, and stays within the limit.
    const exported = await post("/templates/file/export", { sourceCompanyId: companyId }, admin);
    expect(exported.status).toBe(200);
    const { file } = await exported.json() as { file: string };
    expect(file).not.toContain(good);
    // Where playbooks are off, a file with a limit is refused as a whole: never a job without its limit.
    vi.stubEnv("PLAYBOOK_CAPTURE", "false");
    const companies = await db.company.count({ where: { tenantId } });
    expect(await code(await post("/templates/file/import", { file, confirm: true }, admin))).toEqual([409, "playbooks_off"]);
    expect(await db.company.count({ where: { tenantId } })).toBe(companies);
    vi.stubEnv("PLAYBOOK_CAPTURE", "true");
    const imported = await post("/templates/file/import", { file, confirm: true }, admin);
    expect(imported.status).toBe(201);
    const { companyId: copyId } = await imported.json() as { companyId: string };
    const copies = (await list("?companyId=" + copyId, admin)).items;
    expect(copies).toHaveLength(6);
    expect(copies.every((c) => c.imported && c.sourceRunId === null && c.refusal === null)).toBe(true);
    expect(await db.pipeline.count({ where: { companyId: copyId, config: { equals: {} } } })).toBe(1); // the ordinary job
    const copy = copies.find((c) => JSON.stringify(c.cap) === JSON.stringify(pb.cap))!;
    const copyRun = "/pipelines/" + copy.id + "/run";
    expect((await post(copyRun, { budget: { maxUsd: 1.01 } }, admin)).status).toBe(409);
    expect((await post("/webhooks/templates/" + hook + "/install", { companyId: copyId, pipelineId: copy.id }, admin)).status).toBe(409);
    expect((await call("PATCH", "/pipelines/" + copy.id, { trigger: "WEBHOOK" }, admin)).status).toBe(409);
    // A file carries no instructions, so they can be written again. The limit stays.
    expect(file).not.toContain("first draft");
    expect((await call("PATCH", "/pipelines/" + copy.id, { steps }, admin)).status).toBe(200);
    expect(await db.pipeline.findUniqueOrThrow({ where: { id: copy.id } })).toMatchObject({ steps, trigger: "MANUAL" });
    expect((await list("?companyId=" + copyId, admin)).items.find((c) => c.id === copy.id)).toMatchObject({ cap: pb.cap, refusal: null });
    expect((await get("/templates/playbooks/" + copy.id + "/provenance", admin)).status).toBe(404);
    const copied = await post(copyRun, {}, admin);
    expect(copied.status).toBe(201);
    expect((await db.run.findUniqueOrThrow({ where: { id: (await copied.json() as { id: string }).id } })).jobBudget).toEqual(pb.cap);

    // Steps changed behind the guard, or permissions widened: the replay refuses.
    await db.pipeline.update({ where: { id: pb.pipelineId }, data: { steps: [{ name: "Other", order: 0, agentRole: "writer" }] } });
    expect((await post(replay, {})).status).toBe(409);
    await db.pipeline.update({ where: { id: pb.pipelineId }, data: { steps } });
    expect((await post(replay, {})).status).toBe(201);
    await db.agent.update({ where: { id: agent.id }, data: { tools: [...tools, "send_email"] } });
    const widened = await post(replay, {});
    expect(widened.status).toBe(409);
    expect((await widened.json() as { error?: string }).error ?? "").toMatch(/agents or their permissions changed/);
    // And a run made before that agent change can no longer be captured.
    expect((await capture(await makeRun().then(async (id) => {
      await db.agent.update({ where: { id: agent.id }, data: { tools } });
      return id;
    }))).status).toBe(409);
    // A step of a playbook is never rerun outside the runner, whose gate it would skip; the row stays as it was.
    const failedStep = (runId: string) => db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 0, name: "Draft", reasoning: "synthetic",
      status: "FAILED", completedAt: new Date() } });
    const playbookRun = await db.run.create({ data: { pipelineId: pb.pipelineId, tenantId, workspaceId: companyId, status: "FAILED", trigger: "manual",
      ownerUserId: owner, jobBudget: { maxUsd: 1, maxSteps: 5, warnRatio: 0.8 } } });
    const playbookStep = await failedStep(playbookRun.id);
    const rerunRefused = async () => {
      expect(await code(await post("/runs/steps/" + playbookStep.id + "/rerun", {}, admin))).toEqual([409, "playbook_step_rerun_refused"]);
      expect(await db.runStep.findUniqueOrThrow({ where: { id: playbookStep.id } })).toEqual(playbookStep);
      expect(executeStep).not.toHaveBeenCalled();
    };
    await rerunRefused();
    // A damaged marker fails closed.
    await db.pipeline.update({ where: { id: pb.pipelineId }, data: { config: { playbook: "damaged" } } });
    await rerunRefused();
    expect((await post(replay, {})).status).toBe(409);
    expect((await call("PATCH", "/pipelines/" + pb.pipelineId, { trigger: "WEBHOOK" })).status).toBe(409);
    expect((await list()).items.find((i) => i.id === pb.pipelineId)).toMatchObject({ refusal: "playbook_damaged", cap: null });
    expect((await post("/templates/file/export", { sourceCompanyId: companyId }, admin)).status).toBe(409); // no copy without its limit

    // The same failed step of an ordinary pipeline still reruns.
    const ordinary = await failedStep(await makeRun({ status: "FAILED" }));
    expect((await post("/runs/steps/" + ordinary.id + "/rerun", {}, admin)).status).toBe(200);
    expect(executeStep).toHaveBeenCalledTimes(1);

    // Ordinary pipelines keep the legacy budget path unchanged.
    const legacy = await post("/pipelines/" + pipelineId + "/run", { budget: { maxUsd: 50 } });
    expect(legacy.status).toBe(201);
    const { id: legacyId } = await legacy.json() as { id: string };
    expect((await db.run.findUniqueOrThrow({ where: { id: legacyId } })).jobBudget).toEqual({ maxUsd: 50, warnRatio: 0.8 });
    expect((await post("/pipelines/" + pipelineId + "/run", {})).status).toBe(201);
    // Capturing a playbook replay is refused (save the original job's run).
    await db.run.update({ where: { id: r1Id }, data: { status: "COMPLETED", deliveryApprovedAt: new Date(), deliveryApprovedById: owner } });
    const replayCapture = await capture(r1Id);
    expect(replayCapture.status).toBe(409);
    expect((await replayCapture.json() as { error?: string }).error ?? "").toMatch(/original job's run/);
  } finally {
    server.close();
    await dropTenants(db, tenants);
    await db.connector.deleteMany({ where: { id: { in: connectors } } });
    await db.$disconnect();
    await redis.quit().catch(() => undefined);
  }
}, 60_000);
