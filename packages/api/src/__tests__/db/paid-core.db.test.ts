/**
 * BRA-227 PR-4a — the paid-call execution core on a REAL Postgres, through the real executeTool / runApprovedPausedCalls.
 * Also under the restricted runtime role (`aicos_app`, row-level security) when TEST_RUNTIME_DATABASE_URL is set; run the file
 * once with only TEST_DATABASE_URL (schema owner) and once with both (the runtime role is what the code under test connects as).
 * Skips unless TEST_DATABASE_URL is set (db-harness.ts). EXACT_ACTION_APPROVAL is switched on inside this file only.
 * The paid tool is a request-scoped fake; per-minute limits come from a partial mock of the (empty) real map.
 *
 *   A1 two connections race for ONE grant → exactly one runs, one spend row; a refusal inside the transaction rolls back
 *      (grant intact); a crash after the commit leaves the grant burnt + the spend counted and the replay says "may have run"
 *   A2 per-minute counter: the Nth passes, the N+1th is refused (real rows, database clock); concurrent callers cannot pass the
 *      limit; the window reopens; tenant A never fills tenant B's counter
 *   A3/A4 use window on the database clock; the replay spends its own approval
 *   A6 five concurrent identical calls open ONE card
 *   A8 a handler that returns FAILED is recorded failed and the approval says FAILED (never RAN)
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));
const LIMITS = vi.hoisted(() => ({}) as Record<string, number>);
vi.mock("../../modules/approval/paid-spend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/approval/paid-spend")>();
  return { ...actual, PAID_CALLS_PER_MINUTE: LIMITS };
});

const d = hasTestDb ? describe : describe.skip;
const MIN = 60_000;
const viaRun = (tenantId: string) => ({ run: { tenantId } });

d("paid-call execution core on a real database", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let runId: string;
  let otherRunId: string;
  let stepId: string;
  let otherStepId: string;
  let agentId: string;
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;
  let runApprovedPausedCalls: typeof import("../../modules/pipeline/approved-calls").runApprovedPausedCalls;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let createPaidSpend: typeof import("../../modules/approval/paid-spend").createPaidSpend;
  let computeActionHash: typeof import("../../modules/approval/exact-action").computeActionHash;

  const handler = vi.fn();
  const mk = (name: string) => ({
    name, description: "paid", inputSchema: { type: "object", properties: { n: { type: "number" } } },
    meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true, estimateCostUsd: () => 0.01 },
    handler: (i: unknown) => handler(name, i),
  });
  const tool = mk("paid_core");
  const toolB = mk("paid_core_b");

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    ({ runApprovedPausedCalls } = await import("../../modules/pipeline/approved-calls"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    ({ createPaidSpend } = await import("../../modules/approval/paid-spend"));
    ({ computeActionHash } = await import("../../modules/approval/exact-action"));
  });
  // BRA-334: spend rows can no longer be deleted while their tenant exists, so every test gets
  // its own tenants and runs, and the cleanup drops the tenants (the cascade removes the rows).
  async function seedFresh() {
    seed = await seedTenant(db, "pcore");
    other = await seedTenant(db, "pcore-o");
    runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    otherRunId = await seedRun(db, other, "RUNNING", "RUNNING");
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Buyer", role: "buyer", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    stepId = (await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "a", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } })).id;
    otherStepId = (await db.runStep.create({ data: { runId: otherRunId, stepIndex: 0, name: "o", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } })).id;
  }
  afterAll(async () => {
    await db.$disconnect();
  });
  beforeEach(async () => {
    await seedFresh();
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    handler.mockReset();
    handler.mockResolvedValue({ ok: true });
    for (const k of Object.keys(LIMITS)) delete LIMITS[k];
    LIMITS.paid_core = 3;
    LIMITS.paid_core_b = 100;
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await dropTenants(db, [seed.tenantId, other.tenantId]);
  });

  const spendFor = (limitUsd = 100) =>
    createPaidSpend({ limitMicros: Math.round(limitUsd * 1e6), seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });

  async function grantFor(t: { name: string }, input: unknown, o: { forRun?: string; forSeed?: Seed; decidedAgoMs?: number; id?: string } = {}) {
    const forSeed = o.forSeed ?? seed;
    const forRun = o.forRun ?? runId;
    const actionHash = computeActionHash({ tenantId: forSeed.tenantId, runId: forRun, type: "SPEND", toolName: t.name, input, amountUsd: 0.01 });
    const id = o.id ?? randomUUID();
    await db.approval.create({
      data: {
        id, runId: forRun, tenantId: forSeed.tenantId, type: "SPEND", status: "APPROVED", description: "g",
        metadata: { toolName: t.name, input } as never,
        nonce: randomUUID(), actionHash, decidedAt: new Date(Date.now() - (o.decidedAgoMs ?? 1000)), expiresAt: new Date(Date.now() + 600 * MIN),
      },
    });
    return id;
  }
  const call = (t: { name: string }, input: unknown, extra: Record<string, unknown> = {}, forSeed: Seed = seed) =>
    runWithTenant(forSeed.tenantId, () =>
      executeTool(t.name, input, {
        runId: forSeed === seed ? runId : otherRunId, runStepId: forSeed === seed ? stepId : otherStepId,
        companyId: forSeed.companyId, tenantId: forSeed.tenantId, autonomy: "AUTONOMOUS",
        extraTools: new Map([[tool.name, tool as never], [toolB.name, toolB as never]]),
        spend: spendFor(), sequential: true, ...extra,
      } as never),
    );
  const spendRows = (t = seed.tenantId, r = runId) => db.activityLog.findMany({ where: { tenantId: t, resourceId: r, action: "tool.spend" } });
  const consumed = (id: string) => db.approval.findUniqueOrThrow({ where: { id, ...viaRun(seed.tenantId) } }).then((a) => a.consumedAt);

  describe("A1 · one transaction", () => {
    it("two connections race for ONE grant (same approval id): exactly one runs, one spend row, the loser is refused as 'replay refused'", async () => {
      const id = await grantFor(tool, { n: 1 });
      const res = await Promise.all([call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id }), call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id })]);
      expect(res.filter((r) => r.status === "COMPLETED")).toHaveLength(1);
      expect(res.filter((r) => r.replayRefused)).toHaveLength(1);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(await spendRows()).toHaveLength(1);
      expect(await consumed(id)).not.toBeNull();
    });
    it("a refusal INSIDE the transaction (per-minute limit) rolls everything back: the grant is NOT burnt, no second spend row, 'not run'", async () => {
      LIMITS.paid_core = 1;
      const id1 = await grantFor(tool, { n: 1 });
      const id2 = await grantFor(tool, { n: 2 });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id1 })).status).toBe("COMPLETED");
      const r = await call(tool, { n: 2 }, { replayApproved: true, replayApprovalId: id2 });
      expect(r.status).toBe("FAILED");
      expect(r.paidRefused).toBe(true);
      expect(r.paidRefusedPermanent).toBeUndefined();
      expect(await consumed(id2)).toBeNull();
      expect(await spendRows()).toHaveLength(1);
      expect(handler).toHaveBeenCalledTimes(1);
    });
    it("run state, budget: refusals under the lock also leave the grant intact (cancelled run; budget exhausted by a sibling's recorded spend)", async () => {
      const id = await grantFor(tool, { n: 1 });
      await db.run.update({ where: { id: runId }, data: { status: "CANCELLED" } });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id })).paidRefused).toBe(true);
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: runId, details: { toolName: "other", estimatedMicros: 999_999 } as never } });
      const r = await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id, spend: spendFor(1) });
      expect(r.paidRefused).toBe(true);
      expect(await consumed(id)).toBeNull();
      expect(handler).not.toHaveBeenCalled();
    });
    it("BRA-356: only the server correction releases budget for an approved replay", async () => {
      const { recordSpendAdjust } = await import("../../modules/approval/paid-spend");
      const tenantId = seed.tenantId;
      const id = await grantFor(tool, { n: 1 });
      const log = { tenantId, actor: "system", resource: "run", resourceId: runId };
      const reserve = await db.activityLog.create({
        data: { ...log, action: "tool.spend", details: { toolName: "other", estimatedMicros: 999_999 } },
      });
      await db.activityLog.create({
        data: { ...log, action: "tool.spend.adjust", details: { runId, spendId: reserve.id, actualMicros: 0 } },
      });
      const replay = () => call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id, spend: spendFor(1) });
      expect((await replay()).paidRefused).toBe(true);
      expect(await consumed(id)).toBeNull();
      expect(handler).not.toHaveBeenCalled();

      expect(await recordSpendAdjust(db, {
        tenantId, runId, spendId: reserve.id, estimateMicros: 999_999, actualUsd: 0.5,
      })).toBe(true);
      expect((await replay()).status).toBe("COMPLETED");
      expect(handler).toHaveBeenCalledTimes(1);
      expect(await consumed(id)).not.toBeNull();
    });
    it("a crash AFTER the commit (before the handler): the grant is burnt, the estimate stays counted, the handler never ran, a later replay says 'may have run' and runs nothing", async () => {
      const t = tool;
      const input = { n: 7 };
      // the real gate opens the card, a human approves it
      const opened = await call(t, input);
      expect(opened.status).toBe("PENDING_APPROVAL");
      const approvalId = opened.approvalId as string;
      await db.approval.update({ where: { id: approvalId, ...viaRun(seed.tenantId) }, data: { status: "APPROVED", decidedAt: new Date() } });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      const crashing = { ...spendFor(), charge: () => { throw new Error("simulated crash after commit"); } };
      await expect(call(t, input, { replayApproved: true, replayApprovalId: approvalId, spend: crashing })).rejects.toThrow(/simulated crash/);
      expect(handler).not.toHaveBeenCalled();
      expect(await consumed(approvalId)).not.toBeNull();
      expect(await spendRows()).toHaveLength(1);
      const messages = [
        { role: "user", content: "task" },
        { role: "assistant", content: "calling", toolCalls: [{ id: "c0", name: t.name, input }] },
        { role: "tool", toolCallId: "c0", content: JSON.stringify({ error: approvalPauseText(approvalId) }) },
      ];
      await db.runStep.update({ where: { id: stepId }, data: { transcript: { messages } as never } });
      const replay = await runWithTenant(seed.tenantId, () => runApprovedPausedCalls({
        runId, runStepId: stepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS",
        messages: messages as never, approvalIds: [approvalId], allowedToolNames: [],
        extraTools: new Map([[t.name, t as never]]), spend: spendFor(),
      } as never));
      expect(replay.outcomes[0]).toMatchObject({ state: "NOT_RUN", mayHaveRun: true });
      expect(handler).not.toHaveBeenCalled();
      expect(await spendRows()).toHaveLength(1);
    });
    it("replay: a refusal under the lock is reported as 'not run' (transient, approval stays usable), never as 'run by the platform and failed'", async () => {
      LIMITS.paid_core = 1;
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: runId, details: { toolName: "paid_core", estimatedMicros: 1 } as never } });
      const input = { n: 8 };
      const opened = await call(tool, input);
      const approvalId = opened.approvalId as string;
      await db.approval.update({ where: { id: approvalId, ...viaRun(seed.tenantId) }, data: { status: "APPROVED", decidedAt: new Date() } });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      const messages = [
        { role: "user", content: "task" },
        { role: "assistant", content: "calling", toolCalls: [{ id: "c0", name: tool.name, input }] },
        { role: "tool", toolCallId: "c0", content: JSON.stringify({ error: approvalPauseText(approvalId) }) },
      ];
      await db.runStep.update({ where: { id: stepId }, data: { transcript: { messages } as never } });
      const replay = await runWithTenant(seed.tenantId, () => runApprovedPausedCalls({
        runId, runStepId: stepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS",
        messages: messages as never, approvalIds: [approvalId], allowedToolNames: [],
        extraTools: new Map([[tool.name, tool as never]]), spend: spendFor(),
      } as never));
      expect(replay.outcomes[0].state).toBe("NOT_RUN");
      const shown = JSON.stringify(replay.messages);
      expect(shown).not.toMatch(/run by the platform and failed/);
      expect(shown).toContain(`replayableApprovalId`);
      expect(await consumed(approvalId)).toBeNull();
      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe("A2 · per-minute counter", () => {
    it("limit 3 on real rows: calls 1-3 pass, the 4th is refused with its grant unspent", async () => {
      const ids: string[] = [];
      for (let n = 0; n < 4; n++) ids.push(await grantFor(tool, { n }));
      for (let n = 0; n < 3; n++) expect((await call(tool, { n }, { replayApproved: true, replayApprovalId: ids[n] })).status, `call ${n + 1}`).toBe("COMPLETED");
      const fourth = await call(tool, { n: 3 }, { replayApproved: true, replayApprovalId: ids[3] });
      expect(fourth.paidRefused).toBe(true);
      expect(await consumed(ids[3])).toBeNull();
      expect(handler).toHaveBeenCalledTimes(3);
    });
    it("CONCURRENT: six callers on two connections race for a limit of 2: at most two run, the rest are refused with their grants intact", async () => {
      LIMITS.paid_core = 2;
      const ids: string[] = [];
      for (let n = 0; n < 6; n++) ids.push(await grantFor(tool, { n }));
      const res = await Promise.all(ids.map((id, n) => call(tool, { n }, { replayApproved: true, replayApprovalId: id })));
      expect(res.filter((r) => r.status === "COMPLETED")).toHaveLength(2);
      expect(res.filter((r) => r.paidRefused)).toHaveLength(4);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(await spendRows()).toHaveLength(2);
      let unspent = 0;
      for (const id of ids) if ((await consumed(id)) === null) unspent += 1;
      expect(unspent).toBe(4);
    });
    // BRA-334: a spend row can no longer be UPDATEd, so the aged row is INSERTed. The real path writes the first row (the call
    // must COMPLETE and its row must match the per-minute count query); a second tenant gets an aged copy of that row's details.
    async function realCallThenAgedCopy(ageMs: number) {
      LIMITS.paid_core = 1;
      const id1 = await grantFor(tool, { n: 1 });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id1 })).status).toBe("COMPLETED");
      const real = (await spendRows())[0];
      const [counted] = (await db.$queryRaw`SELECT count(*)::int AS n FROM activity_log al WHERE al.tenant_id = ${seed.tenantId} AND al.action = 'tool.spend' AND al.details->>'toolName' = ${tool.name} AND al.created_at >= (clock_timestamp() AT TIME ZONE 'UTC') - interval '60 seconds'`) as Array<{ n: number }>;
      expect(counted.n).toBe(1); // the row the real path wrote is exactly what the count query counts
      await db.$executeRaw`INSERT INTO activity_log (id, tenant_id, actor, action, resource, resource_id, details, created_at) VALUES (${randomUUID()}, ${other.tenantId}, 'system', 'tool.spend', 'run', ${otherRunId}, ${JSON.stringify(real.details)}::jsonb, (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(secs => ${ageMs / 1000}))`;
      const id2 = await grantFor(tool, { n: 2 }, { forRun: otherRunId, forSeed: other });
      return call(tool, { n: 2 }, { replayApproved: true, replayApprovalId: id2 }, other);
    }
    it("the window: the real path's row aged to 59 s still counts (database clock)", async () => {
      expect((await realCallThenAgedCopy(59_000)).paidRefused).toBe(true);
    });
    it("the window: the real path's row aged to 61 s no longer counts (database clock)", async () => {
      expect((await realCallThenAgedCopy(61_000)).status).toBe("COMPLETED");
    });
    it("the application clock does not decide: with the app clock 10 minutes ahead the fresh rows still count", async () => {
      LIMITS.paid_core = 1;
      const id1 = await grantFor(tool, { n: 1 });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id1 })).status).toBe("COMPLETED");
      const id2 = await grantFor(tool, { n: 2 });
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * MIN });
      const r = await call(tool, { n: 2 }, { replayApproved: true, replayApprovalId: id2 });
      vi.useRealTimers();
      expect(r.paidRefused).toBe(true);
    });
    it("a paid tool with no entry in the map is refused on a real database too (limit unknown)", async () => {
      delete LIMITS.paid_core;
      const id = await grantFor(tool, { n: 1 });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id })).paidRefused).toBe(true);
      expect(await consumed(id)).toBeNull();
    });
    it("tenant scope: tenant A's calls never fill tenant B's counter, and B's count never blocks A (same tool name)", async () => {
      LIMITS.paid_core = 3;
      for (let n = 0; n < 3; n++) {
        const id = await grantFor(tool, { n });
        expect((await call(tool, { n }, { replayApproved: true, replayApprovalId: id })).status).toBe("COMPLETED");
      }
      // tenant B: its own three calls all pass although A is at its limit
      for (let n = 0; n < 3; n++) {
        const actionHash = computeActionHash({ tenantId: other.tenantId, runId: otherRunId, type: "SPEND", toolName: tool.name, input: { n }, amountUsd: 0.01 });
        const id = randomUUID();
        await db.approval.create({ data: { id, runId: otherRunId, tenantId: other.tenantId, type: "SPEND", status: "APPROVED", description: "g", nonce: randomUUID(), actionHash, decidedAt: new Date(), expiresAt: new Date(Date.now() + 600 * MIN) } });
        expect((await call(tool, { n }, { replayApproved: true, replayApprovalId: id }, other)).status, `B call ${n + 1}`).toBe("COMPLETED");
      }
      expect(await spendRows(other.tenantId, otherRunId)).toHaveLength(3);
      // and B's fourth is refused by B's own counter
      const h4 = computeActionHash({ tenantId: other.tenantId, runId: otherRunId, type: "SPEND", toolName: tool.name, input: { n: 9 }, amountUsd: 0.01 });
      const id4 = randomUUID();
      await db.approval.create({ data: { id: id4, runId: otherRunId, tenantId: other.tenantId, type: "SPEND", status: "APPROVED", description: "g", nonce: randomUUID(), actionHash: h4, decidedAt: new Date(), expiresAt: new Date(Date.now() + 600 * MIN) } });
      expect((await call(tool, { n: 9 }, { replayApproved: true, replayApprovalId: id4 }, other)).paidRefused).toBe(true);
    });
    it("the limit is per tool: a second tool of the same tenant has its own counter", async () => {
      LIMITS.paid_core = 1;
      const a = await grantFor(tool, { n: 1 });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: a })).status).toBe("COMPLETED");
      const b = await grantFor(toolB, { n: 1 });
      expect((await call(toolB, { n: 1 }, { replayApproved: true, replayApprovalId: b })).status).toBe("COMPLETED");
    });
  });

  describe("A3 / A4 · use window and own approval on a real database", () => {
    it("a grant decided 31 minutes ago is not spent (replay refused, grant stays), one decided 10 minutes ago is", async () => {
      const old = await grantFor(tool, { n: 1 }, { decidedAgoMs: 31 * MIN });
      const r = await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: old });
      expect(r.replayRefused).toBe(true);
      expect(await consumed(old)).toBeNull();
      await db.approval.deleteMany({ where: { id: old } });
      const fresh = await grantFor(tool, { n: 1 }, { decidedAgoMs: 10 * MIN });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: fresh })).status).toBe("COMPLETED");
    });
    it("a grant with NO decision time is not spent", async () => {
      const id = await grantFor(tool, { n: 1 });
      await db.approval.update({ where: { id, ...viaRun(seed.tenantId) }, data: { decidedAt: null } });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id })).replayRefused).toBe(true);
      expect(await consumed(id)).toBeNull();
    });
    it("two eligible grants for the same action: the replay of the NEWER approval spends the newer; the older stays unspent", async () => {
      const oldId = await grantFor(tool, { n: 1 }, { decidedAgoMs: 20 * MIN });
      const newId = await grantFor(tool, { n: 1 }, { decidedAgoMs: 5 * MIN });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: newId })).status).toBe("COMPLETED");
      expect(await consumed(newId)).not.toBeNull();
      expect(await consumed(oldId)).toBeNull();
      expect((await spendRows())[0].details).toMatchObject({ approvalId: newId });
    });
  });

  describe("A6 · one card", () => {
    it("five CONCURRENT identical calls (no grant) open exactly ONE pending card", async () => {
      const res = await Promise.all(Array.from({ length: 5 }, () => call(tool, { n: 5 })));
      expect(res.every((r) => r.status === "PENDING_APPROVAL")).toBe(true);
      expect(new Set(res.map((r) => r.approvalId)).size).toBe(1);
      expect(await db.approval.count({ where: { runId, tenantId: seed.tenantId, status: "PENDING" } })).toBe(1);
    });
    it("a different input gets its own card; after the first card's grant was spent the same input asks again", async () => {
      const a = await call(tool, { n: 1 });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } }); // a card parks the run; the next call of the turn needs it RUNNING again
      const b = await call(tool, { n: 2 });
      expect(a.approvalId).not.toBe(b.approvalId);
      expect(await db.approval.count({ where: { runId, tenantId: seed.tenantId, status: "PENDING" } })).toBe(2);
      await db.approval.update({ where: { id: a.approvalId as string, ...viaRun(seed.tenantId) }, data: { status: "APPROVED", decidedAt: new Date() } });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: a.approvalId })).status).toBe("COMPLETED");
      const again = await call(tool, { n: 1 });
      expect(again.status).toBe("PENDING_APPROVAL");
      expect(again.approvalId).not.toBe(a.approvalId);
    });
    it("another tenant's identical action never lands on this tenant's card", async () => {
      const a = await call(tool, { n: 1 });
      const b = await call(tool, { n: 1 }, {}, other);
      expect(a.approvalId).not.toBe(b.approvalId);
    });
  });

  describe("A8 · handler FAILED", () => {
    it("a handler that RETURNS {status:'FAILED'}: spend result 'failed', the replay outcome FAILED, the approval's execution state FAILED (not RAN); the estimate stays counted", async () => {
      handler.mockResolvedValue({ status: "FAILED", error: "provider said no" });
      const input = { n: 11 };
      const opened = await call(tool, input);
      const approvalId = opened.approvalId as string;
      await db.approval.update({ where: { id: approvalId, ...viaRun(seed.tenantId) }, data: { status: "APPROVED", decidedAt: new Date() } });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      const messages = [
        { role: "user", content: "task" },
        { role: "assistant", content: "calling", toolCalls: [{ id: "c0", name: tool.name, input }] },
        { role: "tool", toolCallId: "c0", content: JSON.stringify({ error: approvalPauseText(approvalId) }) },
      ];
      await db.runStep.update({ where: { id: stepId }, data: { transcript: { messages } as never } });
      const replay = await runWithTenant(seed.tenantId, () => runApprovedPausedCalls({
        runId, runStepId: stepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS",
        messages: messages as never, approvalIds: [approvalId], allowedToolNames: [],
        extraTools: new Map([[tool.name, tool as never]]), spend: spendFor(),
      } as never));
      expect(replay.outcomes[0].state).toBe("FAILED");
      const a = await db.approval.findUniqueOrThrow({ where: { id: approvalId, ...viaRun(seed.tenantId) } });
      expect(a.metadata).toMatchObject({ execution: { state: "FAILED" } });
      const results = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId, action: "tool.spend.result" } });
      expect(results.map((r) => (r.details as { outcome: string }).outcome)).toEqual(["failed"]);
      expect(await spendRows()).toHaveLength(1);
    });
  });
});
