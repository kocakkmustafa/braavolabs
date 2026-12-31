/**
 * BRA-227 PR-2b-2 — md.18 (13) and (14): the two ORTA findings of the second independent confirmation of #383 (teyit2-383.md).
 * Real Postgres; the paid tool is a spy. Skips unless TEST_DATABASE_URL is set. EXACT_ACTION_APPROVAL is ON inside this file only.
 *
 *  (13) The per-minute call limit is checked BEFORE the human's approval (grant) is spent: a full limit, a race with another call
 *       and an unreadable limit check all leave the approval UNSPENT (DEFERRED), never "approved but not run".
 *  (14) A replay that breaks halfway never leaves the model with the stale "call it again, it will run once" guidance for a call
 *       that already ran: a later approval whose status read fails is reported "not run, outcome unknown, do not repeat".
 *
 * Fault injection: `lib/db`'s prisma is a thin pass-through proxy; `inject` makes `toolCall.count` / `run.findFirst` throw on demand.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const inject = vi.hoisted(() => ({ countFails: 0, runFindFirstFails: 0 }));
vi.mock("../../lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/db")>();
  const real = actual.prisma as unknown as Record<string, unknown>;
  const over = (delegate: Record<string, unknown>, name: string, counter: "countFails" | "runFindFirstFails") =>
    new Proxy(delegate, {
      get(t, k) {
        if (k === name) {
          return (...a: unknown[]) => {
            if (inject[counter] > 0) { inject[counter]--; return Promise.reject(new Error("injected database fault")); }
            return (t[name] as (...x: unknown[]) => unknown)(...a);
          };
        }
        return t[k as string];
      },
    });
  const prisma = new Proxy(real, {
    get(t, k) {
      if (k === "toolCall") return over(t.toolCall as Record<string, unknown>, "count", "countFails");
      if (k === "run") return over(t.run as Record<string, unknown>, "findFirst", "runFindFirstFails");
      const v = t[k as string];
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { ...actual, prisma };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
const connectorTools = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../../modules/marketplace/dynamic-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/marketplace/dynamic-tools")>();
  return { ...actual, listConnectorToolsForTenant: async () => connectorTools.list };
});

const d = hasTestDb ? describe : describe.skip;
const viaRun = (tenantId: string) => ({ run: { tenantId } });
type Msg = { role: "user" | "assistant" | "tool"; content: string; toolCallId?: string; toolCalls?: Array<{ id: string; name: string; input: unknown }> };

const paidHandler = vi.fn();
const paidTool = (name: string, rateLimit?: number) => ({
  name,
  description: "paid tool (test)",
  inputSchema: { type: "object", properties: {} },
  meta: { requiresApproval: true, riskLevel: "medium" as const, moneyTouching: true, ...(rateLimit ? { rateLimit } : {}) },
  handler: (...a: unknown[]) => paidHandler(name, ...a),
});

d("md.18 (13)/(14): approvals are never burned by a refused or broken execution", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let agentId: string;
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;
  let runApprovedPausedCalls: typeof import("../../modules/pipeline/approved-calls").runApprovedPausedCalls;

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "r2bfault");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN",
      companyMemberships: { create: { tenantId: seed.tenantId, companyId: seed.companyId } } } });
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Buyer", role: "buyer", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    ({ executeTool: executeToolFn } = await import("../../modules/agent/tool-executor"));
    ({ runApprovedPausedCalls } = await import("../../modules/pipeline/approved-calls"));
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    inject.countFails = 0;
    inject.runFindFirstFails = 0;
    paidHandler.mockReset();
    paidHandler.mockResolvedValue({ ok: true });
  });
  afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; inject.countFails = 0; inject.runFindFirstFails = 0; });

  const inTenant = async <T,>(fn: () => Promise<T>) => (await import("../../lib/tenant-context")).runWithTenant(seed.tenantId, fn);
  const ctxOf = (runId: string, runStepId: string, tools: ReturnType<typeof paidTool>[]) => ({
    runId, runStepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS" as const, stopOnApproval: true,
    extraTools: new Map(tools.map((t) => [t.name, t as never])),
  });
  const approvalRow = (id: string) => db.approval.findUniqueOrThrow({ where: { id, ...viaRun(seed.tenantId) } });

  /** A RUNNING run with a paused step row; the real gate has opened one APPROVED approval per call. */
  async function paused(calls: Array<{ tool: ReturnType<typeof paidTool>; input: unknown }>) {
    const runId = await seedRun(db, seed, "RUNNING");
    const step = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "buy", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } });
    const tools = calls.map((c) => c.tool);
    const ids: string[] = [];
    for (const c of calls) {
      const res = await inTenant(() => executeToolFn(c.tool.name, c.input, ctxOf(runId, step.id, tools) as never));
      expect(res.status).toBe("PENDING_APPROVAL");
      ids.push(res.approvalId as string);
    }
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { status: "RUNNING" } });
    for (const id of ids) await db.approval.update({ where: { id, ...viaRun(seed.tenantId) }, data: { status: "APPROVED", decidedBy: userId, decidedAt: new Date() } });
    const messages: Msg[] = [
      { role: "user", content: "task" },
      { role: "assistant", content: "calling", toolCalls: calls.map((c, i) => ({ id: `c${i}`, name: c.tool.name, input: c.input })) },
      ...calls.map((_c, i): Msg => ({ role: "tool", toolCallId: `c${i}`, content: JSON.stringify({ error: approvalPauseText(ids[i]) }) })),
    ];
    await db.runStep.update({ where: { id: step.id, ...viaRun(seed.tenantId) }, data: { transcript: { messages } as never } });
    return { runId, stepId: step.id, ids, messages, tools };
  }
  const replay = (p: Awaited<ReturnType<typeof paused>>) =>
    inTenant(() => runApprovedPausedCalls({
      runId: p.runId, runStepId: p.stepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS",
      messages: p.messages as never, approvalIds: p.ids, allowedToolNames: [],
      extraTools: new Map(p.tools.map((t) => [t.name, t as never])),
    }));
  const blocker = (stepId: string, toolName: string) => db.toolCall.create({ data: { runStepId: stepId, toolName, input: {} as never, status: "COMPLETED" } });

  it("(13a) the model repeats an APPROVED call while the limit is full: refused with the limit text, the approval is NOT spent; with room again the same approval runs the call once", async () => {
    const t = paidTool("paid_f13a", 1);
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    const full = await blocker(p.stepId, t.name);
    const refused = await inTenant(() => executeToolFn(t.name, { q: "a" }, ctxOf(p.runId, p.stepId, [t]) as never));
    expect(refused.status).toBe("FAILED");
    expect(refused.error).toMatch(/Rate limit exceeded/);
    expect(paidHandler).not.toHaveBeenCalled();
    expect((await approvalRow(p.ids[0])).consumedAt).toBeNull();
    await db.toolCall.delete({ where: { id: full.id } });
    const ok = await inTenant(() => executeToolFn(t.name, { q: "a" }, ctxOf(p.runId, p.stepId, [t]) as never));
    expect(ok.status).toBe("COMPLETED");
    expect(paidHandler).toHaveBeenCalledTimes(1);
    expect((await approvalRow(p.ids[0])).consumedAt).not.toBeNull();
  });

  it("(13b) a replay that loses the race for the last slot (the pre-check passed, the limit filled before the grant): reported as deferred, the approval is NOT spent", async () => {
    const t = paidTool("paid_f13b", 1);
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    await blocker(p.stepId, t.name);
    const res = await inTenant(() => executeToolFn(t.name, { q: "a" }, { ...ctxOf(p.runId, p.stepId, [t]), replayApproved: true } as never));
    expect(res.status).toBe("FAILED");
    expect(res.rateLimited).toBe(true);
    expect(paidHandler).not.toHaveBeenCalled();
    expect((await approvalRow(p.ids[0])).consumedAt).toBeNull();
  });

  it.skipIf(!process.env.TEST_REDIS_URL)("(13d) approved calls that begin together: the last free one of the minute runs, the others keep their approval", async () => {
    const t = paidTool("paid_f13d", 1);
    // One limit, three cards: asking a person takes nothing of the minute.
    const p = await paused([{ tool: t, input: { q: 1 } }, { tool: t, input: { q: 2 } }, { tool: t, input: { q: 3 } }]);
    paidHandler.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 150)); return { ok: true }; });
    const all = await Promise.all([1, 2, 3].map((q) => inTenant(() => executeToolFn(t.name, { q }, ctxOf(p.runId, p.stepId, [t]) as never))));
    expect(all.map((r) => r.status).sort()).toEqual(["COMPLETED", "FAILED", "FAILED"]);
    expect(paidHandler).toHaveBeenCalledTimes(1);
    for (const [i, r] of all.entries()) {
      if (r.status === "FAILED") expect(r).toMatchObject({ rateLimited: true, error: expect.stringMatching(/^Rate limit exceeded: 1\/1/) });
      expect((await approvalRow(p.ids[i])).consumedAt === null).toBe(r.status === "FAILED");
    }
  });

  it.skipIf(!process.env.TEST_REDIS_URL)("(13e) calls without an approval that begin together keep to the limit too", async () => {
    const t = { ...paidTool("free_f13e", 2), meta: { requiresApproval: false, riskLevel: "low" as const, moneyTouching: false, rateLimit: 2 } };
    const runId = await seedRun(db, seed, "RUNNING");
    const step = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "read", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } });
    paidHandler.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 150)); return { ok: true }; });
    const call = (q: number) => inTenant(() => executeToolFn(t.name, { q }, ctxOf(runId, step.id, [t as never]) as never));
    const all = await Promise.all([1, 2, 3, 4, 5].map(call));
    expect(all.filter((r) => r.status === "COMPLETED")).toHaveLength(2);
    expect(all.filter((r) => /^Rate limit exceeded: 2\/2/.test(r.error ?? ""))).toHaveLength(3);
    expect(paidHandler).toHaveBeenCalledTimes(2);
    expect((await call(6)).status).toBe("FAILED");
  });

  it("(13c) the limit check itself cannot be read (database fault): the call is NOT run and the approval is NOT spent; the replay reports DEFERRED, not 'ran and failed'", async () => {
    const t = paidTool("paid_f13c", 1);
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    inject.countFails = 2; // the replay's pre-check swallows the first fault; the executor's own check must not
    const r = await replay(p);
    expect(inject.countFails).toBe(0);
    expect(paidHandler).not.toHaveBeenCalled();
    expect(r.outcomes).toEqual([expect.objectContaining({ approvalId: p.ids[0], state: "DEFERRED" })]);
    expect((await approvalRow(p.ids[0])).consumedAt).toBeNull();
  });

  it("(14) a replay that breaks halfway: the call that RAN is reported RAN, the later approval is 'not run, outcome unknown, do not repeat' — never 'call it again'", async () => {
    const a = paidTool("paid_f14a");
    const b = paidTool("paid_f14b");
    const p = await paused([{ tool: a, input: { q: 1 } }, { tool: b, input: { q: 2 } }]);
    // the status read of the SECOND approval fails after the first call already ran
    paidHandler.mockImplementation(async () => { inject.runFindFirstFails = 1; return { ok: true }; });
    const r = await replay(p);
    expect(paidHandler).toHaveBeenCalledTimes(1);
    expect(r.outcomes.map((o) => o.state)).toEqual(["RAN", "NOT_RUN"]);
    const tool = r.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content) as { error?: string });
    expect(tool[1].error).toMatch(/Do not repeat it without asking the user/);
    expect(JSON.stringify(r.messages)).not.toMatch(/call it again/i);
    expect(JSON.stringify(r.messages)).not.toContain("Action paused");
  });
});
