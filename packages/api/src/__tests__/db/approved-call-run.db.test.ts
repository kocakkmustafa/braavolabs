/**
 * BRA-227 PR-2b-1 (R) — the executor itself runs an APPROVED paused call, without asking the model to repeat it (md.18:
 * required before EXACT_ACTION_APPROVAL may be opened live; the flag stays OFF in production). Real Postgres; the paid tool
 * is a spy; the model of the end-to-end case is scripted and does NOTHING after the resume.
 * Skips unless TEST_DATABASE_URL is set (the end-to-end block also needs TEST_REDIS_URL).
 *
 * Decided by Yönetim (2026-12-05): ids in order, a failing call does not stop the others and the user sees which one failed ·
 * a full rate limit DEFERS (not run, grant NOT consumed, visible on the approval and in the activity log) · the single source of
 * the input is the APPROVED input (approval.metadata.input), never the model's later text · tenant scope is re-injected by the
 * server (executeTool) · hierarchical loops are out of scope.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { ApprovalPauseInterrupt } from "../../modules/agent/claude";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const loopMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
// the paid test tool is resolved by the executor like a tenant connector tool (a real paid tool is a registered one)
const connectorTools = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../../modules/marketplace/dynamic-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/marketplace/dynamic-tools")>();
  return { ...actual, listConnectorToolsForTenant: async () => connectorTools.list };
});

const d = hasTestDb ? describe : describe.skip;
const dRedis = hasTestDb && TEST_REDIS_URL ? describe : describe.skip;
const viaRun = (tenantId: string) => ({ run: { tenantId } });

type Msg = { role: "user" | "assistant" | "tool" | "system"; content: string; toolCallId?: string; toolCalls?: Array<{ id: string; name: string; input: unknown }> };
type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function getHandler(router: Router, method: string, path: string): Handler {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 30_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const paidHandler = vi.fn();
const actionTool = (name: string) => ({
  name,
  description: "non-money side-effecting tool (test)",
  inputSchema: { type: "object", properties: {} },
  meta: { requiresApproval: true, riskLevel: "medium" as const, moneyTouching: false },
  handler: (...a: unknown[]) => paidHandler(name, ...a),
});
const paidTool = (name: string, rateLimit?: number) => ({
  name,
  description: "paid tool (test)",
  inputSchema: { type: "object", properties: {} },
  meta: { requiresApproval: true, riskLevel: "medium" as const, moneyTouching: true, ...(rateLimit ? { rateLimit } : {}) },
  handler: (...a: unknown[]) => paidHandler(name, ...a),
});

d("R: the executor runs an approved paused call (module)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let agentId: string;
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;
  let runApprovedPausedCalls: typeof import("../../modules/pipeline/approved-calls").runApprovedPausedCalls;

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "r2b");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: userId, role: "MEMBER" } });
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
    paidHandler.mockReset();
    paidHandler.mockResolvedValue({ ok: true });
  });
  afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; });

  const inTenant = async <T,>(fn: () => Promise<T>) => (await import("../../lib/tenant-context")).runWithTenant(seed.tenantId, fn);
  const ctxOf = (runId: string, runStepId: string, tool: ReturnType<typeof paidTool>[], autonomy: "SUPERVISED" | "AUTONOMOUS" = "AUTONOMOUS") => ({
    runId, runStepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy, stopOnApproval: true,
    extraTools: new Map(tool.map((t) => [t.name, t as never])),
  });

  /** A RUNNING run with a paused step row, whose real gate has opened one approval per call (decided as `decision`). */
  async function paused(calls: Array<{ tool: ReturnType<typeof paidTool>; input: unknown }>, decision: "APPROVED" | "REJECTED" | "PENDING" = "APPROVED", runStatus: "RUNNING" | "CANCELLED" = "RUNNING", pauseAutonomy: "SUPERVISED" | "AUTONOMOUS" = "AUTONOMOUS") {
    const runId = await seedRun(db, seed, "RUNNING");
    const step = await db.runStep.create({
      data: { runId, agentId, stepIndex: 0, name: "buy", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() },
    });
    const tools = calls.map((c) => c.tool);
    const ids: string[] = [];
    for (const c of calls) {
      const res = await inTenant(() => executeToolFn(c.tool.name, c.input, { ...ctxOf(runId, step.id, tools, pauseAutonomy) } as never));
      expect(res.status).toBe("PENDING_APPROVAL");
      // the gate parks the run; the decide path puts it back to RUNNING before the resume (driveApprovedRun)
      ids.push(res.approvalId as string);
    }
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { status: runStatus } });
    if (decision !== "PENDING") {
      for (const id of ids) await db.approval.update({ where: { id, ...viaRun(seed.tenantId) }, data: { status: decision, decidedBy: userId, decidedAt: new Date() } });
    }
    const messages: Msg[] = [
      { role: "user", content: "task" },
      { role: "assistant", content: "calling", toolCalls: calls.map((c, i) => ({ id: `c${i}`, name: c.tool.name, input: c.input })) },
      ...calls.map((_c, i): Msg => ({ role: "tool", toolCallId: `c${i}`, content: JSON.stringify({ error: approvalPauseText(ids[i]) }) })),
    ];
    await db.runStep.update({ where: { id: step.id, ...viaRun(seed.tenantId) }, data: { transcript: { messages } as never } });
    return { runId, stepId: step.id, ids, messages, tools };
  }
  const run = (p: Awaited<ReturnType<typeof paused>>, extra: Record<string, unknown> = {}) =>
    inTenant(() => runApprovedPausedCalls({
      runId: p.runId, runStepId: p.stepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS",
      messages: p.messages as never, approvalIds: p.ids, allowedToolNames: [],
      extraTools: new Map(p.tools.map((t) => [t.name, t as never])), ...extra,
    }));
  const toolMsg = (r: { messages: Msg[] }, i: number) => JSON.parse(r.messages.filter((m) => m.role === "tool")[i].content) as { output?: unknown; error?: string; ok?: boolean };
  const approvalRow = (id: string) => db.approval.findUniqueOrThrow({ where: { id, ...viaRun(seed.tenantId) } });

  it("approved + unconsumed: the executor runs the call ONCE, the tool message carries the real result, the grant is consumed, the outcome is recorded on the approval", async () => {
    const t = paidTool("paid_a");
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    const r = await run(p);
    expect(paidHandler).toHaveBeenCalledTimes(1);
    expect(paidHandler.mock.calls[0][1]).toMatchObject({ q: "a" });
    expect(r.outcomes).toEqual([expect.objectContaining({ approvalId: p.ids[0], state: "RAN", toolName: "paid_a" })]);
    expect(JSON.stringify(toolMsg(r, 0))).toContain("ok");
    expect(JSON.stringify(r.messages)).not.toContain("Action paused");
    const a = await approvalRow(p.ids[0]);
    expect(a.consumedAt).not.toBeNull();
    expect(a.metadata).toMatchObject({ execution: { state: "RAN" } });
    // the checkpoint on the row now holds the result (a second worker / a crash sees it)
    const stored = (await db.runStep.findUniqueOrThrow({ where: { id: p.stepId, ...viaRun(seed.tenantId) } })).transcript as { messages: Msg[] };
    expect(JSON.stringify(stored.messages)).not.toContain("Action paused");
  });

  it("the APPROVED input is the single source: a different input in the model's own tool call is ignored", async () => {
    const t = paidTool("paid_b");
    const p = await paused([{ tool: t, input: { q: "approved" } }]);
    (p.messages[1].toolCalls as Array<{ input: unknown }>)[0].input = { q: "something else" };
    await run(p);
    expect(paidHandler).toHaveBeenCalledTimes(1);
    expect(paidHandler.mock.calls[0][1]).toMatchObject({ q: "approved" });
  });

  it("two workers resuming at once (double enqueue / double claim): the call runs at most once", async () => {
    const t = paidTool("paid_c");
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    const [r1, r2] = await Promise.all([run(p), run(p)]);
    expect(paidHandler).toHaveBeenCalledTimes(1);
    expect([r1.outcomes[0].state, r2.outcomes[0].state].sort()).toEqual(["NOT_RUN", "RAN"]);
  });

  it("an already-run call is never run again by a later resume; a RECORDED outcome is reported as it was (md.18 (11): never 'not run')", async () => {
    const t = paidTool("paid_d");
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    await run(p);
    paidHandler.mockClear();
    const again = await run(p); // same stale checkpoint, the outcome RAN is recorded on the approval
    expect(paidHandler).not.toHaveBeenCalled();
    expect(again.outcomes[0].state).toBe("RAN");
    expect(JSON.stringify(toolMsg(again, 0))).toMatch(/already run/i);
    expect(JSON.stringify(toolMsg(again, 0))).toMatch(/do not repeat/i);
  });

  it("the crash-between-consume-and-write case (grant spent, NO outcome recorded): never run again; the message says it may have run and the outcome is unknown", async () => {
    const t = paidTool("paid_d2");
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    await run(p);
    const row = await approvalRow(p.ids[0]);
    const { execution: _gone, ...meta } = row.metadata as Record<string, unknown>; // the result record was never written
    await db.approval.update({ where: { id: p.ids[0], ...viaRun(seed.tenantId) }, data: { metadata: meta as never } });
    paidHandler.mockClear();
    const again = await run(p);
    expect(paidHandler).not.toHaveBeenCalled();
    expect(again.outcomes[0].state).toBe("NOT_RUN");
    expect(toolMsg(again, 0).error).toMatch(/may have run/i);
    expect(toolMsg(again, 0).error).toMatch(/unknown|do not repeat/i);
  });

  it("a STALE recorded outcome (written BEFORE the grant was spent, e.g. an earlier FAILED attempt) is not trusted: reported 'may have run, unknown', never run again", async () => {
    const t = paidTool("paid_stale");
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    await run(p);
    const row = await approvalRow(p.ids[0]);
    const meta = row.metadata as Record<string, unknown>;
    // an earlier attempt failed before spending the grant; the later attempt spent it and died before writing its result
    const staleAt = new Date(row.consumedAt!.getTime() - 60_000).toISOString();
    await db.approval.update({ where: { id: p.ids[0], ...viaRun(seed.tenantId) }, data: { metadata: { ...meta, execution: { state: "FAILED", at: staleAt, error: "earlier attempt failed" } } as never } });
    paidHandler.mockClear();
    const again = await run(p);
    expect(paidHandler).not.toHaveBeenCalled();
    expect(again.outcomes[0].state).toBe("NOT_RUN");
    expect(toolMsg(again, 0).error).toMatch(/may have run/i);
    expect(JSON.stringify(toolMsg(again, 0))).not.toMatch(/earlier attempt failed/);
  });

  it.each([
    ["REJECTED", "REJECTED" as const],
    ["still PENDING", "PENDING" as const],
  ])("%s: nothing runs, the paused text stays", async (_l, decision) => {
    const t = paidTool("paid_e");
    const p = await paused([{ tool: t, input: { q: "a" } }], decision);
    const r = await run(p);
    expect(paidHandler).not.toHaveBeenCalled();
    expect(r.outcomes[0].state).toBe("NOT_RUN");
  });

  it("an expired grant does not run and is not consumed", async () => {
    const t = paidTool("paid_f");
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    await db.approval.update({ where: { id: p.ids[0], ...viaRun(seed.tenantId) }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    const r = await run(p);
    expect(paidHandler).not.toHaveBeenCalled();
    expect(r.outcomes[0].state).toBe("NOT_RUN");
    expect((await approvalRow(p.ids[0])).metadata).toMatchObject({ execution: { state: "NOT_RUN" } });
  });

  // Codex #383 P2 (agent/tool-executor.ts): the agent was SUPERVISED when the non-money call paused and is AUTONOMOUS on resume,
  // so the autonomy gate no longer applies — the replay must STILL spend a valid grant (hash + expiry + single use).
  it("non-money call, agent switched SUPERVISED -> AUTONOMOUS: an expired grant does NOT run", async () => {
    const t = actionTool("action_a");
    const p = await paused([{ tool: t, input: { q: "a" } }], "APPROVED", "RUNNING", "SUPERVISED");
    await db.approval.update({ where: { id: p.ids[0], ...viaRun(seed.tenantId) }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    const r = await run(p);
    expect(paidHandler).not.toHaveBeenCalled();
    expect(r.outcomes[0].state).toBe("NOT_RUN");
    expect((await approvalRow(p.ids[0])).consumedAt).toBeNull();
  });

  it("non-money call, agent switched SUPERVISED -> AUTONOMOUS: a changed input (hash mismatch) does NOT run", async () => {
    const t = actionTool("action_b");
    const p = await paused([{ tool: t, input: { q: "approved" } }], "APPROVED", "RUNNING", "SUPERVISED");
    const a = await approvalRow(p.ids[0]);
    await db.approval.update({ where: { id: p.ids[0], ...viaRun(seed.tenantId) }, data: { metadata: { ...(a.metadata as object), input: { q: "tampered" } } as never } });
    const r = await run(p);
    expect(paidHandler).not.toHaveBeenCalled();
    expect(r.outcomes[0].state).toBe("NOT_RUN");
  });

  it("non-money call, agent switched SUPERVISED -> AUTONOMOUS: a valid grant runs ONCE and is consumed (a second replay of the stale checkpoint runs nothing)", async () => {
    const t = actionTool("action_c");
    const p = await paused([{ tool: t, input: { q: "a" } }], "APPROVED", "RUNNING", "SUPERVISED");
    const r = await run(p);
    expect(paidHandler).toHaveBeenCalledTimes(1);
    expect(r.outcomes[0].state).toBe("RAN");
    expect((await approvalRow(p.ids[0])).consumedAt).not.toBeNull();
    const again = await run(p); // stale checkpoint (the original messages): the recorded outcome is reported, nothing runs
    expect(paidHandler).toHaveBeenCalledTimes(1);
    expect(again.outcomes[0].state).toBe("RAN");
  });

  // Codex #383 P2 (pipeline/executor.ts): the replay writes a tool_calls row; its id must reach the step result (usage meter)
  it("a RAN / FAILED replay reports the id of the tool_calls row it wrote", async () => {
    const t = paidTool("paid_ids");
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    const r = await run(p);
    const rows = await db.toolCall.findMany({ where: { runStepId: p.stepId } });
    expect(rows).toHaveLength(1);
    expect(r.outcomes[0]).toMatchObject({ state: "RAN", toolCallId: rows[0].id });
  });

  // Codex #383 P2 (approved-calls.ts:173; teyit Ş2): the model may call ONLY the tools the agent has NOW (agent.tools + the
  // request-scoped connector tools). A removal made while the call awaited approval must also stop the REPLAY — before the grant is spent.
  describe("the agent's CURRENT tool allowlist applies to the replay", () => {
    const staticTool = paidTool("static_removed");
    beforeAll(async () => { (await import("../../modules/agent/registry")).registerTool(staticTool as never); });
    const runStatic = (p: Awaited<ReturnType<typeof paused>>, allowedToolNames: string[]) =>
      inTenant(() => runApprovedPausedCalls({
        runId: p.runId, runStepId: p.stepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS",
        messages: p.messages as never, approvalIds: p.ids, allowedToolNames,
      }));

    it("a static tool removed from the agent while awaiting approval is NOT run and its grant is NOT spent", async () => {
      const p = await paused([{ tool: staticTool, input: { q: "a" } }]);
      const r = await runStatic(p, ["something_else"]);
      expect(paidHandler).not.toHaveBeenCalled();
      expect(r.outcomes[0].state).toBe("NOT_RUN");
      expect(r.outcomes[0].error).toMatch(/no longer available to this agent/);
      expect((await approvalRow(p.ids[0])).consumedAt).toBeNull();
      expect(JSON.stringify(toolMsg(r, 0))).toContain("not run");
    });

    it("the same static tool still on the agent runs once", async () => {
      const p = await paused([{ tool: staticTool, input: { q: "a" } }]);
      const r = await runStatic(p, ["static_removed"]);
      expect(paidHandler).toHaveBeenCalledTimes(1);
      expect(r.outcomes[0].state).toBe("RAN");
    });

    it("a request-scoped connector tool is allowed through extraTools (same union as the loop)", async () => {
      const t = paidTool("connector_ok");
      const p = await paused([{ tool: t, input: { q: "a" } }]);
      const r = await inTenant(() => runApprovedPausedCalls({
        runId: p.runId, runStepId: p.stepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS",
        messages: p.messages as never, approvalIds: p.ids, allowedToolNames: [], extraTools: new Map([[t.name, t as never]]),
      }));
      expect(r.outcomes[0].state).toBe("RAN");
    });
  });

  it("a run that is not RUNNING (stopped) never executes an approved call", async () => {
    const t = paidTool("paid_g");
    const p = await paused([{ tool: t, input: { q: "a" } }], "APPROVED", "CANCELLED");
    const r = await run(p);
    expect(paidHandler).not.toHaveBeenCalled();
    expect(r.outcomes[0].state).toBe("NOT_RUN");
    expect((await approvalRow(p.ids[0])).consumedAt).toBeNull();
  });

  it("rate limit full: DEFERRED — not run, the grant is NOT consumed, visible on the approval and in the activity log; the message tells the model to call again with the same input", async () => {
    const t = paidTool("paid_h", 1);
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    await db.toolCall.create({ data: { runStepId: p.stepId, toolName: "paid_h", input: {} as never, status: "COMPLETED" } }); // one call in the last minute
    const r = await run(p);
    expect(paidHandler).not.toHaveBeenCalled();
    expect(r.outcomes[0].state).toBe("DEFERRED");
    const a = await approvalRow(p.ids[0]);
    expect(a.consumedAt).toBeNull();
    expect(a.metadata).toMatchObject({ execution: { state: "DEFERRED" } });
    expect(await db.activityLog.findFirst({ where: { tenantId: seed.tenantId, resourceId: p.ids[0], action: "approval.run_deferred" } })).not.toBeNull();
    expect(toolMsg(r, 0).error).toMatch(/postponed/i);
    expect(toolMsg(r, 0).error).toMatch(/same input/i);
  });

  it("#383 Ş3: the recorded paused attempts do not fill the rate limit — the approved call is NOT deferred and its grant is spent on a real run", async () => {
    const t = paidTool("paid_rl_paused", 2);
    const p = await paused([{ tool: t, input: { q: "a" } }, { tool: t, input: { q: "b" } }]);
    // what the park branch writes for the paused leg (#374): one pause-text row per paused attempt, inside the minute
    await db.toolCall.createMany({ data: p.ids.map((id) => ({ runStepId: p.stepId, toolName: t.name, input: {} as never, output: {} as never, status: "FAILED" as const, durationMs: 1, error: approvalPauseText(id) })) });
    const r = await run(p);
    expect(r.outcomes.map((o) => o.state)).toEqual(["RAN", "RAN"]);
    expect(paidHandler).toHaveBeenCalledTimes(2);
  });

  it("two approved calls: ids in order; one fails -> the other still runs, and each message says which call failed", async () => {
    const a = paidTool("paid_i1");
    const b = paidTool("paid_i2");
    const p = await paused([{ tool: a, input: { q: 1 } }, { tool: b, input: { q: 2 } }]);
    paidHandler.mockImplementation(async (name: string) => { if (name === "paid_i1") throw new Error("boom"); return { ok: true }; });
    const r = await run(p);
    expect(paidHandler).toHaveBeenCalledTimes(2);
    const byId = new Map(r.outcomes.map((o) => [o.approvalId, o.state]));
    expect([...byId.values()].sort()).toEqual(["FAILED", "RAN"]);
    const failedIdx = p.ids.findIndex((id) => byId.get(id) === "FAILED");
    expect(toolMsg(r, failedIdx).error).toMatch(/boom/);
    expect(toolMsg(r, failedIdx === 0 ? 1 : 0).error).toBeUndefined();
    // order = approval id order
    const order = paidHandler.mock.calls.map((c) => c[0]);
    const expected = [...p.ids].sort().map((id) => (id === p.ids[0] ? "paid_i1" : "paid_i2"));
    expect(order).toEqual(expected);
  });

  it("INPUT and EXTERNAL_CONTROL approvals (and unknown ids) are never replayed", async () => {
    const t = paidTool("paid_j");
    const p = await paused([{ tool: t, input: { q: "a" } }]);
    const other = await db.approval.create({ data: { id: randomUUID(), runId: p.runId, type: "INPUT", status: "APPROVED", description: "q", tenantId: seed.tenantId, metadata: { toolName: "paid_j", input: { q: "a" } } as never } });
    const r = await run({ ...p, ids: [other.id, "does-not-exist"] });
    expect(paidHandler).not.toHaveBeenCalled();
    expect(r.outcomes.every((o) => o.state === "NOT_RUN")).toBe(true);
  });

  it("another tenant's approval id is never touched", async () => {
    const other = await seedTenant(db, "r2b-o");
    try {
      const t = paidTool("paid_k");
      const p = await paused([{ tool: t, input: { q: "a" } }]);
      const r = await inTenant(() => runApprovedPausedCalls({
        runId: p.runId, runStepId: p.stepId, tenantId: other.tenantId, companyId: other.companyId, autonomy: "AUTONOMOUS",
        messages: p.messages as never, approvalIds: p.ids, allowedToolNames: [], extraTools: new Map(p.tools.map((x) => [x.name, x as never])),
      }));
      expect(paidHandler).not.toHaveBeenCalled();
      expect(r.outcomes.every((o) => o.state === "NOT_RUN")).toBe(true);
      expect((await approvalRow(p.ids[0])).consumedAt).toBeNull();
    } finally {
      await dropTenants(db, [other.tenantId]);
    }
  });
});

// BRA-550: hook budget (vitest default 10 s) - the dynamic imports of the runner/queue/router modules and the worker drain run for much longer than that on a loaded machine
const HOOK_MS = 120_000;
dRedis("R: end to end — the model does NOTHING after the approval, the approved action still runs once", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let decide: Handler;
  let enqueueRun: (id: string) => Promise<string>;
  let closeWorkers: () => Promise<void>;
  let getQueueJob: (id: string) => Promise<{ getState: () => Promise<string> } | undefined>;
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;
  let seenResume: Msg[][];
  let stepsRun: string[];
  const tool = paidTool("paid_x");

  let releaseQueueLock: () => Promise<void>;
  beforeAll(async () => { releaseQueueLock = await acquireRealQueueLock(TEST_REDIS_URL!); }, 300_000); // one real-queue file at a time
  afterAll(async () => { await releaseQueueLock?.(); }); // registered first: runs last, after the worker is closed
  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "r2be");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: userId, role: "MEMBER" } });
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "Buyer", role: "buyer", systemPrompt: "sys", tools: ["paid_x"], autonomy: "AUTONOMOUS" } });
    await db.pipeline.update({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { steps: [{ name: "buy", agentRole: "buyer", order: 0 }, { name: "report", agentRole: "buyer", order: 1 }] as never } });
    ({ executeTool: executeToolFn } = await import("../../modules/agent/tool-executor"));
    const runner = await import("../../modules/pipeline/runner");
    ({ enqueueRun } = runner);
    const queueLib = await import("../../lib/queue");
    ({ closeWorkers } = queueLib);
    getQueueJob = (id) => queueLib.runQueue.getJob(id);
    const { approvalRouter } = await import("../../modules/approval/router");
    decide = getHandler(approvalRouter as Router, "post", "/:id/decide");
    runner.initPipelineRunner();
  }, HOOK_MS);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  }, HOOK_MS);
  beforeEach(() => {
    connectorTools.list = [tool];
    stepsRun = [];
    seenResume = [];
    paidHandler.mockReset();
    paidHandler.mockResolvedValue({ ok: true, via: "handler" });
    loopMock.mockReset();
    loopMock.mockImplementation(async (params: { userMessage: string; resumeMessages?: Msg[]; govContext: Record<string, unknown> }) => {
      const row = await db.runStep.findUniqueOrThrow({ where: { id: params.govContext.runStepId as string, ...viaRun(seed.tenantId) }, select: { name: true } });
      stepsRun.push(row.name);
      if (row.name !== "buy") return { finalContent: "report done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
      if (params.resumeMessages) {
        // THE MODEL DOES NOTHING: it records what it was shown and answers without calling any tool
        seenResume.push(params.resumeMessages);
        return { finalContent: "I will not call anything", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
      }
      const res = await executeToolFn("paid_x", { q: "a" }, { ...(params.govContext as never), extraTools: new Map([[tool.name, tool as never]]) });
      const messages: Msg[] = [
        { role: "user", content: params.userMessage },
        { role: "assistant", content: "calling paid_x", toolCalls: [{ id: "c1", name: "paid_x", input: { q: "a" } }] },
        { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(res.approvalId) }) },
      ];
      await db.runStep.update({ where: { id: params.govContext.runStepId as string, ...viaRun(seed.tenantId) }, data: { transcript: { messages } as never } });
      // like the real loop: the interrupt carries the leg's turns (the paused attempt is a recorded tool call)
      const turns = [{ content: "calling paid_x", inputTokens: 1, outputTokens: 1, costUsd: 0.02, stopReason: "tool_calls", toolCalls: [{ id: "c1", name: "paid_x", input: { q: "a" }, output: null, durationMs: 1, error: approvalPauseText(res.approvalId) }] }];
      throw new ApprovalPauseInterrupt(params.govContext.runId as string, [res.approvalId as string], 0.02, turns);
    });
  });
  afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; });

  async function startRun() {
    const runId = await seedRun(db, seed, "PENDING");
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 1, input: { task: "buy something" } } });
    const { runWithTenant } = await import("../../lib/tenant-context");
    const jobId = await runWithTenant(seed.tenantId, () => enqueueRun(runId));
    return { runId, jobId };
  }
  async function decideNow(approvalId: string, decision: "APPROVED" | "REJECTED") {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
    await runWithTenant(seed.tenantId, async () => {
      await decide({ params: { id: approvalId }, body: { decision }, query: {}, auth: { tenantId: seed.tenantId, userId, role: "ADMIN" } }, res, () => undefined);
    });
  }

  it("approve: the paid handler ran exactly once with NO model call, the resumed model is SHOWN the real result (not the pause text) and told not to call again, the run completes", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const { runId, jobId } = await startRun();
    const approval = await waitFor(async () => db.approval.findFirst({ where: { runId, tenantId: seed.tenantId, status: "PENDING", type: "SPEND" } }), "PENDING approval");
    await waitFor(async () => db.runStep.findFirst({ where: { runId, ...viaRun(seed.tenantId), stepIndex: 0, status: "PENDING" } }), "step 0 PENDING (approval-paused)");
    await waitFor(async () => (await (await getQueueJob(jobId))?.getState()) === "completed", "original queue job finished (parked)");
    expect(paidHandler).not.toHaveBeenCalled();

    await decideNow(approval.id, "APPROVED");
    await waitFor(async () => (await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status === "COMPLETED", "run COMPLETED after approve");
    expect(paidHandler).toHaveBeenCalledTimes(1); // no model call made it; the executor did
    expect(seenResume).toHaveLength(1);
    const shown = JSON.stringify(seenResume[0]);
    expect(shown).toContain("via"); // the handler's real output is in the tool message
    expect(shown).not.toContain("Action paused");
    expect(shown).toMatch(/already (been )?run|ran the approved|do NOT call it again/i);
    expect((await db.approval.findUniqueOrThrow({ where: { id: approval.id, tenantId: seed.tenantId } })).consumedAt).not.toBeNull();
    expect(stepsRun).toEqual(["buy", "buy", "report"]);
    // Codex #383 P2: the executor's own call is counted ONCE although the resumed model called nothing. The step holds TWO
    // tool_calls rows as in the real loop: the recorded paused attempt (#374 f73b2455) + the executed action = 2 (not 1, not 3).
    const stepRow = await db.runStep.findFirstOrThrow({ where: { runId, stepIndex: 0, run: { tenantId: seed.tenantId } } });
    expect(await db.toolCall.count({ where: { runStepId: stepRow.id } })).toBe(2);
    const meter = await db.usageMeter.findFirst({ where: { tenantId: seed.tenantId, metric: "tool_calls" } });
    expect(meter?.value).toBe(2);
  });

  it("reject: the run is CANCELLED, the paid handler never runs (unchanged)", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const { runId, jobId } = await startRun();
    const approval = await waitFor(async () => db.approval.findFirst({ where: { runId, tenantId: seed.tenantId, status: "PENDING", type: "SPEND" } }), "PENDING approval");
    await waitFor(async () => (await (await getQueueJob(jobId))?.getState()) === "completed", "original queue job finished (parked)");
    await decideNow(approval.id, "REJECTED");
    await waitFor(async () => (await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status === "CANCELLED", "run CANCELLED");
    await new Promise((r) => setTimeout(r, 500));
    expect(paidHandler).not.toHaveBeenCalled();
    expect(seenResume).toHaveLength(0);
  });
});
