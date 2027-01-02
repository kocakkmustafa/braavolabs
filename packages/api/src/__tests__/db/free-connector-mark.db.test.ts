/**
 * FREE_CONNECTOR_MARK: an administrator marks a connector as free, and under the provider spend cap a connector without a cap of its own
 * runs only with that mark (modules/marketplace/free-mark.ts). Real Postgres, Redis queue and worker, the real routes for the marks, the
 * install and the start of a run. Stand-ins: the model, the push service and the provider behind the outbound transport. Nothing leaves
 * the machine. Runs as the schema owner and as aicos_app.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Prisma, PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../../modules/agent/registry";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const send = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({ ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: send }));
const model = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async original => ({
  ...await original<typeof import("../../modules/agent/claude")>(), runAgentLoop: (...a: unknown[]) => model(...a),
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined), notifyUser: vi.fn(async () => undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const SWITCH = "FREE_CONNECTOR_MARK";
const OFF = ["RUN_TOOL_LOOP", "MCP_AUTHORITY_READ", "MCP_RUN_AUTHORITY", "MCP_SPEND_PARITY", "CAPPED_CONNECTOR_CALLS", "CONNECTOR_SPEND_TABLE", "ORDERED_RULES_READ", "APPROVALS_WAIT",
  "RUN_BUDGET_SOURCE", "WORK_SESSIONS", "STEP_APPROVAL_GATE", "RUN_COST_CONSENT", "TRIGGER_ORIGIN_GATE", "RUN_TASK_EFFECTS"];
const REFUSED = /has no spend cap and is not marked as free; the action was not run/;
const LONG = 180_000;
type Loop = { userMessage: string; extraTools?: Map<string, ToolDefinition>; govContext: Record<string, unknown> };
type Answer = { status: number; body: any };

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("FREE_CONNECTOR_MARK", () => {
  let db: PrismaClient;
  let mine: Seed;
  let other: Seed;
  let server: Server;
  let base: string;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let list: typeof import("../../modules/marketplace/dynamic-tools").listConnectorToolsForTenant;
  const key = randomUUID() + randomUUID();
  const http = globalThis.fetch;
  const slugs: string[] = [];
  const calls: string[] = [];
  let tools = ["lookup"];
  let meta: Record<string, unknown> | undefined;
  let both: object | undefined;
  let metaField: "meta" | "_meta" = "_meta";
  const people = { OWNER: randomUUID(), ADMIN: randomUUID(), MEMBER: randomUUID(), STRANGER: randomUUID() };

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    for (const flag of OFF) vi.stubEnv(flag, "false");
    vi.stubEnv("JWT_SECRET", key);
    vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
    send.mockImplementation(async (_url: string, init: { body?: string }) => {
      const { id, method, params } = JSON.parse(init.body!);
      if (method === "tools/list") return Response.json({ jsonrpc: "2.0", id, result: { tools: tools.map(name => ({ name, description: "Look up one item" })) } });
      if (method !== "tools/call") return Response.json({ jsonrpc: "2.0", id, result: {} });
      calls.push(params.name);
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "done" }], ...(both ?? (meta ? { [metaField]: meta } : {})) } });
    });
    db = makeClient();
    mine = await seedTenant(db, "freemark");
    other = await seedTenant(db, "freemark2");
    for (const [role, id] of Object.entries(people)) {
      const { tenantId, companyId } = role === "STRANGER" ? other : mine;
      await db.user.create({ data: { id, tenantId, role: (role === "STRANGER" ? "OWNER" : role) as "OWNER", email: id + "@example.invalid" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId: id, role: role === "MEMBER" ? "MEMBER" : "OWNER" } });
    }
    const { marketplaceRouter } = await import("../../modules/marketplace/marketplace.router");
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { errorHandler } = await import("../../middleware/error");
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    ({ listConnectorToolsForTenant: list } = await import("../../modules/marketplace/dynamic-tools"));
    const app = express();
    app.use(express.json());
    app.use("/marketplace", marketplaceRouter);
    app.use("/pipelines", pipelineRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    ({ closeWorkers } = await import("../../lib/queue"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
  }, 600_000);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await new Promise(done => server ? server.close(done) : done(undefined));
    await dropTenants(db, [mine, other].filter(Boolean).map(s => s.tenantId));
    await db.connector.deleteMany({ where: { slug: { in: slugs } } });
    await db.$disconnect();
    await releaseLock?.();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }, LONG);
  beforeEach(() => {
    calls.length = 0;
    tools = ["lookup"];
    meta = undefined;
    metaField = "_meta";
    both = undefined;
    for (const flag of OFF) vi.stubEnv(flag, "false");
    vi.stubEnv(SWITCH, "true");
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
  });

  const as = async (who: keyof typeof people, method: string, path: string, body?: unknown): Promise<Answer> => {
    const { tenantId } = who === "STRANGER" ? other : mine;
    const answer = await http(base + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { "Content-Type": "application/json",
      Authorization: "Bearer " + jwt.sign({ role: who === "STRANGER" ? "OWNER" : who, userId: people[who], tenantId }, key) } });
    return { status: answer.status, body: await answer.json() };
  };
  /** A connector this workspace installed through the route. */
  async function installed(body: object = {}) {
    const slug = "free-" + randomUUID().slice(0, 8);
    slugs.push(slug);
    await db.connector.create({ data: { slug, vendor: "test", description: "Test", name: "Demo " + slug, visibility: "PUBLIC", isApproved: true,
      authMethod: "API_KEY", mcpServerUrl: "https://api.githubcopilot.com/mcp/" } });
    const install = async (more: object = body) => {
      const answer = await as("ADMIN", "POST", `/marketplace/connectors/${slug}/install`, { credentials: { apiKey: "synthetic-only" }, ...more });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return answer.body.id as string;
    };
    const id = await install();
    const row = () => db.tenantConnector.findUniqueOrThrow({ where: { id } });
    const mark = async (markedFree: boolean, who: keyof typeof people = "ADMIN", over: object = {}) =>
      as(who, "PUT", `/marketplace/free-marks/${id}`, { markedFree, accountRevision: (await row()).accountRevision, ...over });
    const seen = async () => (await as("ADMIN", "GET", "/marketplace/free-marks")).body.connectors.find((c: { id: string }) => c.id === id);
    const name = `mcp_${slug}_lookup`;
    /** What the runtime offers of it, and what it names as left out. */
    const offer = async () => {
      const left: string[] = [];
      const all = await runWithTenant(mine.tenantId, () => list(mine.tenantId, left));
      return { tool: all.find(t => t.name === name), left: left.filter(n => n.startsWith(`mcp_${slug}_`)) };
    };
    return { id, slug, name, install, row, mark, seen, offer, refresh: () => as("ADMIN", "POST", `/marketplace/connectors/${slug}/refresh`, {}) };
  }
  /** One call of an offered tool as a step at work makes it. */
  async function callOf(tool: ToolDefinition) {
    const { tenantId, companyId, pipelineId } = mine;
    const agent = await db.agent.create({ data: { companyId, name: "a", role: "a-" + randomUUID().slice(0, 8), systemPrompt: "t", tools: [tool.name] } });
    const run = await db.run.create({ data: { tenantId, workspaceId: companyId, pipelineId, status: "PENDING" } });
    await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
    const step = await db.runStep.create({ data: { runId: run.id, agentId: agent.id, status: "RUNNING", name: "s", stepIndex: 0, reasoning: "synthetic", startedAt: new Date() } });
    const context = { tenantId, companyId, runId: run.id, runStepId: step.id, claimStartedAt: step.startedAt, sequential: true, extraTools: new Map([[tool.name, tool]]) };
    const out = await runWithTenant(tenantId, () => executeTool(tool.name, { q: "one" }, context as never));
    return { ...out, cards: await db.approval.count({ where: { runId: run.id } }), row: await db.toolCall.findFirst({ where: { runStepId: step.id } }) };
  }
  const events = (id: string) => db.activityLog.findMany({ where: { tenantId: mine.tenantId, action: "marketplace.free_mark", resourceId: id }, orderBy: { createdAt: "asc" } });

  describe("the mark", () => {
    it("an administrator sets it and takes it away, and both are written down once", async () => {
      const c = await installed();
      expect(await c.seen()).toMatchObject({ state: "unmarked", closed: true, limitUsd: null, profile: "default" });
      expect((await c.mark(true)).status).toBe(200);
      expect((await c.mark(true, "OWNER")).status).toBe(200);
      expect(await c.seen()).toMatchObject({ state: "free", closed: false });
      expect((await c.mark(false)).status).toBe(200);
      expect(await c.seen()).toMatchObject({ state: "unmarked", closed: true });
      expect((await events(c.id)).map(e => [e.actor, e.details])).toEqual([
        [people.ADMIN, { slug: c.slug, profile: "default", markedFree: true }], [people.ADMIN, { slug: c.slug, profile: "default", markedFree: false }]]);
    });

    it("a member can neither read nor set it, and another workspace neither sees nor changes it", async () => {
      const c = await installed();
      expect((await c.mark(true, "MEMBER")).status).toBe(403);
      expect((await as("MEMBER", "GET", "/marketplace/free-marks")).status).toBe(403);
      expect((await c.mark(true, "STRANGER")).status).toBe(404);
      expect((await as("STRANGER", "GET", "/marketplace/free-marks")).body).toEqual({ asked: true, connectors: [] });
      expect((await c.row()).markedFree).toBe(false);
      await c.mark(true);
      expect((await c.mark(false, "STRANGER")).status).toBe(404);
      expect((await c.row()).markedFree).toBe(true);
    });

    it("is refused for a connector with a cap, with a reported cost or with an amount nobody can read", async () => {
      const capped = await installed({ spendCapUsd: 4 });
      expect(await capped.seen()).toMatchObject({ state: "limited", limitUsd: 4, closed: false });
      expect(await capped.mark(true)).toMatchObject({ status: 409, body: { code: "CONNECTOR_COSTS_MONEY" } });
      const billed = await installed();
      await db.tenantConnectorSpend.update({ where: { installationId: billed.id }, data: { spendUsd: 0.001 } });
      expect(await billed.seen()).toMatchObject({ state: "billed", closed: true });
      expect(await billed.mark(true)).toMatchObject({ status: 409, body: { code: "CONNECTOR_COSTS_MONEY" } });
      expect([(await capped.row()).markedFree, (await billed.row()).markedFree]).toEqual([false, false]);
    });

    it("counts for the account the administrator saw: connected anew it is gone, and an old page cannot set it", async () => {
      const c = await installed();
      const { accountRevision } = await c.row();
      await c.mark(true);
      await c.install();
      expect((await c.row()).markedFree).toBe(false);
      expect(await c.mark(true, "ADMIN", { accountRevision })).toMatchObject({ status: 409, body: { code: "CONNECTOR_CHANGED" } });
      expect((await c.row()).markedFree).toBe(false);
      expect((await c.mark(true)).status).toBe(200);
    });

    it("stays when the same tools are read again and ends when the tools are others", async () => {
      const c = await installed();
      await c.mark(true);
      expect((await c.refresh()).status).toBe(200);
      expect((await c.row()).markedFree).toBe(true);
      tools = ["lookup", "premium_lookup"];
      expect((await c.refresh()).status).toBe(200);
      expect((await c.row()).markedFree).toBe(false);
    });

    it("a switched off connector is not listed and cannot be marked; a body of another shape is refused", async () => {
      const c = await installed();
      expect((await c.mark(true, "ADMIN", { spendCapUsd: 5 })).status).toBe(400);
      expect((await c.mark("yes" as never)).status).toBe(400);
      await db.tenantConnector.update({ where: { id: c.id }, data: { isEnabled: false } });
      expect(await c.seen()).toBeUndefined();
      expect((await c.mark(true)).status).toBe(404);
    });

    it("with the switch off there are no such routes, and the list of installs never shows the mark", async () => {
      const c = await installed();
      await c.mark(true);
      const row = async () => (await as("MEMBER", "GET", "/marketplace/installed")).body.find((i: { id: string }) => i.id === c.id);
      for (const key of ["markedFree", "costReported"]) expect(await row()).not.toHaveProperty(key);
      vi.stubEnv(SWITCH, "false");
      expect((await as("ADMIN", "GET", "/marketplace/free-marks")).status).toBe(404);
      expect((await c.mark(false)).status).toBe(404);
      expect((await c.row()).markedFree).toBe(true);
      for (const key of ["markedFree", "costReported"]) expect(await row()).not.toHaveProperty(key);
    });
  });

  describe("under the provider spend cap", () => {
    it("without a cap and a mark it is not offered and named as left out; marked it runs as before", async () => {
      const c = await installed();
      expect(await c.offer()).toEqual({ tool: undefined, left: [c.name] });
      await c.mark(true);
      const { tool, left } = await c.offer();
      expect(left).toEqual([]);
      expect(tool?.meta).toEqual({ requiresApproval: false, riskLevel: "low", moneyTouching: false });
      expect(await callOf(tool!)).toMatchObject({ status: "COMPLETED", cards: 0 });
      expect(calls).toEqual(["lookup"]);
    });

    it("names only what the connector was allowed to do", async () => {
      tools = ["lookup", "other"];
      const c = await installed({ scopes: ["lookup"] });
      expect(await c.offer()).toEqual({ tool: undefined, left: [c.name] });
    });

    it("a tool that was offered before the mark was taken away is refused: failed, nothing sent", async () => {
      const c = await installed();
      await c.mark(true);
      const { tool } = await c.offer();
      await c.mark(false);
      const out = await callOf(tool!);
      expect(out).toMatchObject({ status: "FAILED", error: expect.stringMatching(REFUSED), notSent: true, row: { status: "FAILED" } });
      expect(out).not.toHaveProperty("outcomeUnknown");
      expect(calls).toEqual([]);
      const { refusalReason } = await import("../../modules/spend-cap/refusal-reason");
      expect(refusalReason(out.error!)?.code).toBe("CONNECTOR_NOT_FREE");
    });

    it("a connector with a cap follows the rules for its cap, marked or not", async () => {
      const c = await installed({ spendCapUsd: 4 });
      await db.tenantConnector.update({ where: { id: c.id }, data: { markedFree: true } });
      const { tool, left } = await c.offer();
      expect(left).toEqual([]);
      expect(await callOf(tool!)).toMatchObject({ status: "COMPLETED" });
      vi.stubEnv("MCP_SPEND_PARITY", "true");
      expect(await c.offer()).toEqual({ tool: undefined, left: [] });
      vi.stubEnv("CAPPED_CONNECTOR_CALLS", "true");
      expect((await c.offer()).tool?.meta).toMatchObject({ paidBy: "tenant", moneyTouching: true, requiresApproval: true });
    });

    it.each(["cap off", "switch off"])("%s: an unmarked connector is used as before", async what => {
      vi.stubEnv(what === "cap off" ? "PROVIDER_SPEND_CAP" : SWITCH, "false");
      const c = await installed();
      const { tool, left } = await c.offer();
      expect(left).toEqual([]);
      expect(await callOf(tool!)).toMatchObject({ status: "COMPLETED" });
      expect(calls).toEqual(["lookup"]);
    });

    // 0.004 is rounded away in the old column of the install: the mark alone has to end.
    it.each((["false", "true"] as const).flatMap(parity => (["_meta", "meta"] as const).flatMap(field => [1.25, 0.004].map(costUsd => [parity, costUsd, field] as const))),
    )("MCP_SPEND_PARITY %s: a marked one that reports %s USD in %s loses the mark and is closed", async (parity, costUsd, field) => {
      vi.stubEnv("MCP_SPEND_PARITY", parity);
      metaField = field;
      const c = await installed();
      await c.mark(true);
      const { tool } = await c.offer();
      meta = { costUsd };
      expect(await callOf(tool!)).toMatchObject({ status: "COMPLETED" });
      expect((await c.row()).markedFree).toBe(false);
      expect((await events(c.id)).at(-1)).toMatchObject({ actor: "system", details: { slug: c.slug, markedFree: false, costUsd } });
      expect((await c.offer()).tool).toBeUndefined();
      expect((await callOf(tool!)).status === "COMPLETED" && calls.length > 1).toBe(false);
      // Also where the total of the install rounds the amount away.
      expect(await c.seen()).toMatchObject({ state: expect.stringMatching(/^(billed|limited)$/) });
      expect(await c.mark(true)).toMatchObject({ status: 409, body: { code: "CONNECTOR_COSTS_MONEY" } });
      expect(calls).toEqual(["lookup"]);
    });

    it.each(["1.25", -3])("a cost nobody can read (%s) ends the mark too, and zero does not", async costUsd => {
      const c = await installed();
      await c.mark(true);
      const { tool } = await c.offer();
      meta = { costUsd: 0 };
      expect(await callOf(tool!)).toMatchObject({ status: "COMPLETED" });
      expect((await c.row()).markedFree).toBe(true);
      meta = { costUsd };
      expect(await callOf(tool!)).toMatchObject({ status: "COMPLETED" });
      expect((await c.row()).markedFree).toBe(false);
      expect((await events(c.id)).at(-1)).toMatchObject({ actor: "system", details: { markedFree: false, costUsd: null } });
      expect((await c.offer()).tool).toBeUndefined();
      expect(await c.seen()).toMatchObject({ state: "billed" });
      expect(await c.mark(true)).toMatchObject({ status: 409, body: { code: "CONNECTOR_COSTS_MONEY" } });
    });

    it("a noted cost closes it also where a mark stands beside the note", async () => {
      const c = await installed();
      await c.mark(true);
      const { tool } = await c.offer();
      await db.tenantConnector.update({ where: { id: c.id }, data: { costReported: true } });
      expect(await c.offer()).toEqual({ tool: undefined, left: [c.name] });
      expect(await c.seen()).toMatchObject({ state: "billed", closed: true });
      expect(await callOf(tool!)).toMatchObject({ status: "FAILED", error: expect.stringMatching(REFUSED) });
      expect(calls).toEqual([]);
    });

    describe("a mark and a noted cost at the same moment", () => {
      /** Holds the row, changes it and lets go only when `second` waits for it. */
      async function behind<T>(id: string, change: Prisma.TenantConnectorUpdateInput, second: () => Promise<T>): Promise<T> {
        let going: Promise<T> | undefined;
        await db.$transaction(async tx => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM tenant_connectors WHERE id = ${id} FOR UPDATE`;
          going = second();
          going.catch(() => undefined);
          await vi.waitFor(async () => {
            const [{ waiting }] = await db.$queryRaw<{ waiting: boolean }[]>`
              SELECT EXISTS (SELECT FROM pg_stat_activity WHERE ${holder.pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
            expect(waiting).toBe(true);
          }, { timeout: 10_000, interval: 10 });
          await tx.tenantConnector.update({ where: { id }, data: change });
        }, { timeout: 20_000 });
        return going!;
      }
      const note = async (c: { id: string; slug: string }) => {
        const { noteConnectorCost } = await import("../../modules/marketplace/free-mark");
        await runWithTenant(mine.tenantId, () => noteConnectorCost(mine.tenantId, c.id, c.slug, 0.004));
      };

      it("the mark is first: the note ends it and writes that down", async () => {
        const c = await installed();
        await behind(c.id, { markedFree: true }, () => note(c));
        expect(await c.row()).toMatchObject({ markedFree: false, costReported: true });
        expect((await events(c.id)).map(e => [e.actor, e.details])).toEqual([["system", { slug: c.slug, markedFree: false, costUsd: 0.004 }]]);
      });

      it("the note is first: the mark is refused", async () => {
        const c = await installed();
        expect(await behind(c.id, { costReported: true }, () => c.mark(true))).toMatchObject({ status: 409, body: { code: "CONNECTOR_CHANGED" } });
        expect(await c.row()).toMatchObject({ markedFree: false, costReported: true });
        expect(await events(c.id)).toEqual([]);
      });

      it("in whatever order they come, one state is left and no further call is sent", async () => {
        for (let round = 0; round < 25; round++) {
          vi.stubEnv("PROVIDER_SPEND_CAP", "false");
          const c = await installed();
          const { tool } = await c.offer();
          const pause = (ms: number) => new Promise(done => setTimeout(done, ms));
          await Promise.all([pause(round % 5).then(() => note(c)), pause(Math.floor(round / 5)).then(() => c.mark(true))]);
          expect(await c.row(), `round ${round}`).toMatchObject({ markedFree: false, costReported: true });
          vi.stubEnv("PROVIDER_SPEND_CAP", "true");
          expect(await c.offer()).toEqual({ tool: undefined, left: [c.name] });
          expect(await callOf(tool!)).toMatchObject({ status: "FAILED", error: expect.stringMatching(REFUSED) });
        }
        expect(calls).toEqual([]);
      }, LONG);
    });

    it("a cost in one of the two fields counts when the other says zero", async () => {
      const c = await installed();
      await c.mark(true);
      const { tool } = await c.offer();
      both = { meta: { costUsd: 0 }, _meta: { costUsd: 2 } };
      await callOf(tool!);
      expect((await c.row()).markedFree).toBe(false);
    });

    it("a cost of a connector that nobody marked yet cannot be marked away, however small", async () => {
      vi.stubEnv("PROVIDER_SPEND_CAP", "false");
      const c = await installed();
      meta = { costUsd: 0.004 };
      await callOf((await c.offer()).tool!);
      expect(await c.seen()).toMatchObject({ state: "billed" });
      expect(await c.mark(true)).toMatchObject({ status: 409, body: { code: "CONNECTOR_COSTS_MONEY" } });
      expect(await events(c.id)).toEqual([]);
      // Connected anew it stays so, as the total does: only a limit opens it.
      await c.install();
      expect(await c.seen()).toMatchObject({ state: "billed" });
    });

    it("the note stays when the connector is revoked and connected anew; removed and installed again it is a new install that can be marked", async () => {
      const c = await installed();
      const { noteConnectorCost } = await import("../../modules/marketplace/free-mark");
      const note = () => runWithTenant(mine.tenantId, () => noteConnectorCost(mine.tenantId, c.id, c.slug, 0.004));
      await c.mark(true);
      await note();
      expect((await as("ADMIN", "POST", `/marketplace/connectors/${c.slug}/revoke`, {})).status).toBe(200);
      expect(await c.install()).toBe(c.id);
      expect(await c.seen()).toMatchObject({ state: "billed", closed: true });
      expect(await c.mark(true)).toMatchObject({ status: 409, body: { code: "CONNECTOR_COSTS_MONEY" } });

      expect((await as("ADMIN", "POST", `/marketplace/connectors/${c.slug}/uninstall`, {})).status).toBe(200);
      const id = await c.install();
      expect(id).not.toBe(c.id);
      const row = () => db.tenantConnector.findUniqueOrThrow({ where: { id } });
      const seen = async () => (await as("ADMIN", "GET", "/marketplace/free-marks")).body.connectors.find((i: { id: string }) => i.id === id);
      expect(await seen()).toMatchObject({ state: "unmarked", closed: true });
      expect(await c.offer()).toEqual({ tool: undefined, left: [c.name] });
      const { accountRevision } = await row();
      expect((await as("ADMIN", "PUT", `/marketplace/free-marks/${id}`, { markedFree: true, accountRevision })).status).toBe(200);
      // A late note of the removed install is not about this one.
      await note();
      expect(await row()).toMatchObject({ markedFree: true, costReported: false });
      expect(await seen()).toMatchObject({ state: "free", closed: false });
      expect(await callOf((await c.offer()).tool!)).toMatchObject({ status: "COMPLETED" });
      expect(calls).toEqual(["lookup"]);
    });

    it("while the marks are collected a cost in _meta is already noted; with the switch off it is not read, as before", async () => {
      vi.stubEnv("PROVIDER_SPEND_CAP", "false");
      meta = { costUsd: 1.25 };
      const spent = async (id: string) => Number((await db.tenantConnectorSpend.findUniqueOrThrow({ where: { installationId: id } })).spendUsd);
      const noted = await installed();
      await callOf((await noted.offer()).tool!);
      expect(await spent(noted.id)).toBe(1.25);
      expect(await noted.seen()).toMatchObject({ state: "billed" });
      const limited = await installed({ spendCapUsd: 4 });
      await callOf((await limited.offer()).tool!);
      expect(await spent(limited.id)).toBe(0);
      vi.stubEnv(SWITCH, "false");
      const before = await installed();
      await callOf((await before.offer()).tool!);
      expect(await spent(before.id)).toBe(0);
      for (const c of [limited, before]) expect((await c.row()).costReported).toBe(false);
    });

    it("a reported cost closes it also while the mark still stands", async () => {
      const c = await installed();
      await c.mark(true);
      const { tool } = await c.offer();
      await db.tenantConnectorSpend.update({ where: { installationId: c.id }, data: { spendUsd: 0.5 } });
      expect(await c.offer()).toEqual({ tool: undefined, left: [c.name] });
      expect(await callOf(tool!)).toMatchObject({ status: "FAILED", error: expect.stringMatching(REFUSED) });
      expect(calls).toEqual([]);
    });
  });

  it("a run says what it had to do without and who can change it; once the connector is marked the run uses it", async () => {
    const c = await installed();
    const { tenantId, companyId } = mine;
    const seen: Array<{ tools: string[]; prompt: string }> = [];
    model.mockImplementation(async (loop: Loop) => {
      const names = [...loop.extraTools?.keys() ?? []];
      seen.push({ tools: names, prompt: loop.userMessage });
      for (const name of names) await executeTool(name, { q: "one" }, { ...loop.govContext, extraTools: loop.extraTools } as never);
      return { finalContent: "## Reasoning\nDid it.", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
    });
    const role = "walk-" + randomUUID().slice(0, 8);
    await db.agent.create({ data: { companyId, name: role, role, systemPrompt: "t", tools: [c.name], autonomy: "AUTONOMOUS" } });
    const pipeline = await db.pipeline.create({ data: { companyId, name: role, trigger: "MANUAL", steps: [{ name: "act", agentRole: role, order: 0 }] as unknown as Prisma.InputJsonValue } });
    const walk = async () => {
      const started = await as("OWNER", "POST", `/pipelines/${pipeline.id}/run`, {});
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      const runId = started.body.id as string;
      await vi.waitFor(async () => expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toMatch(/COMPLETED|FAILED/), { timeout: 60_000, interval: 50 });
      const done = await db.run.findUniqueOrThrow({ where: { id: runId } });
      expect(done.status, `${done.error} ${JSON.stringify(await db.runStep.findFirst({ where: { runId } }))}`).toBe("COMPLETED");
      return { runId, step: await db.runStep.findFirstOrThrow({ where: { runId } }),
        lines: await db.activityLog.findMany({ where: { tenantId, action: "run.connector_withheld", resourceId: runId } }) };
    };
    const without = await walk();
    expect(seen[0]).toMatchObject({ tools: [], prompt: expect.stringContaining(`NOT available to you in this step: ${c.name}.`) });
    expect(without.step.reasoning).toContain(`This step had to do without these connector tools: lookup (${c.slug}). Under the spending limit a connector without a spend cap of its own`);
    expect(without.lines.map(l => l.details)).toEqual([expect.objectContaining({ reasons: ["not_free"] })]);
    expect(calls).toEqual([]);

    await c.mark(true);
    const withIt = await walk();
    expect(seen[1]!.tools).toEqual([c.name]);
    expect(seen[1]!.prompt).not.toContain("NOT available");
    expect(withIt.lines).toEqual([]);
    expect(withIt.step.reasoning).not.toContain("had to do without");
    expect(calls).toEqual(["lookup"]);
  }, LONG);
});
