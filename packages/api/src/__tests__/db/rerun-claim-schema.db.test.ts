/**
 * MAL-01: `run_steps.rerun_claim` and the triggers of the model ledger (guard_spend_hold) and of the turn counter (guard_run_loop_receipt), asked directly, past all server code.
 * Runs as the role of the server when there is one (aicos_app), else as the owner.
 */
import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, TEST_DB_URL, TEST_RUNTIME_DB_URL, type Seed } from "./db-harness";

bindEnvToTestDb();
const STATUSES = ["PENDING", "RUNNING", "PAUSED", "WAITING_APPROVAL", "COMPLETED", "FAILED", "CANCELLED"] as const;
const at = new Date("2026-12-20T09:59:00.123Z");
const REFUSED = /inactive spend claim/;

describe.skipIf(!hasTestDb)("run_steps.rerun_claim", () => {
  let db: PrismaClient;
  let app: PrismaClient;
  let own: Seed;
  let other: Seed;
  const agents = new Map<string, string>();

  beforeAll(async () => {
    db = makeClient();
    app = new PrismaClient({ datasources: { db: { url: TEST_RUNTIME_DB_URL ?? TEST_DB_URL! } } });
    own = await seedTenant(db, "rerunclaim");
    other = await seedTenant(db, "rerunother");
    for (const seed of [own, other]) {
      agents.set(seed.companyId, (await db.agent.create({ data: { companyId: seed.companyId, name: "operator", role: "operator", systemPrompt: "" } })).id);
    }
  });
  afterAll(async () => {
    await dropTenants(db, [own.tenantId, other.tenantId]);
    await app.$disconnect();
    await db.$disconnect();
  });

  async function attempt(status: (typeof STATUSES)[number], rerunClaim: Date | null, step: Partial<Prisma.RunStepUncheckedCreateInput> = {}) {
    const runId = await seedRun(db, own, "RUNNING", "RUNNING");
    await db.run.update({ where: { id: runId }, data: { status, state: null, completedAt: ["COMPLETED", "FAILED", "CANCELLED"].includes(status) ? new Date("2026-12-20T09:00:00Z") : null } });
    const row = await db.runStep.create({ data: { runId, agentId: agents.get(own.companyId)!, stepIndex: 0, name: "s", status: "RUNNING", reasoning: "seed",
      startedAt: at, rerunClaim, ...step } });
    return { runId, stepId: row.id };
  }
  /** The plain insert, with the tenant of the connection set as the server does. */
  const reserve = (ids: { runId: string; stepId: string }, over: Partial<Prisma.SpendHoldUncheckedCreateInput> = {}, zone = "UTC", tenant = own.tenantId) =>
    app.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenant}, true), set_config('TimeZone', ${zone}, true)`;
      return tx.spendHold.create({ data: { tenantId: own.tenantId, callId: randomUUID(), binding: "b", companyId: own.companyId, projectId: own.pipelineId,
        agentId: agents.get(own.companyId)!, ...ids, claimAt: at, model: "m", keySource: "tenant", payer: "tenant", maximum: 5n, state: "open", ...over } });
    }, { timeout: 30_000, maxWait: 30_000 });

  it.each(STATUSES)("a run on %s: what the mark changes, and what it does not", async (status) => {
    const over = status === "FAILED" || status === "COMPLETED", works = status === "RUNNING";
    for (const [mark, taken] of [[null, works], [new Date(at.getTime() - 1), works], [new Date(at.getTime() + 60_000), works], [at, works || over]] as const) {
      const asked = reserve(await attempt(status, mark));
      if (taken) await expect(asked, String(mark)).resolves.toMatchObject({ state: "open" });
      else await expect(asked, String(mark)).rejects.toThrow(REFUSED);
    }
  });

  it("compares the same moment whatever the time zone of the connection is", async () => {
    await expect(reserve(await attempt("FAILED", at), {}, "Asia/Kolkata")).resolves.toMatchObject({ state: "open" });
    // the same clock figures, read in that zone, are another moment
    await expect(reserve(await attempt("FAILED", new Date(at.getTime() - 5.5 * 3_600_000)), {}, "Asia/Kolkata")).rejects.toThrow(REFUSED);
  });

  it("keeps every other condition for a marked attempt", async () => {
    const good = await attempt("FAILED", at);
    await expect(reserve(good, { claimAt: new Date(at.getTime() - 1) })).rejects.toThrow(REFUSED);
    await expect(reserve(good, { agentId: agents.get(other.companyId)! })).rejects.toThrow(REFUSED);
    await expect(reserve(good, { projectId: other.pipelineId })).rejects.toThrow(REFUSED);
    await expect(reserve(good, { companyId: other.companyId })).rejects.toThrow(REFUSED);
    for (const status of ["PENDING", "COMPLETED", "FAILED", "ROLLED_BACK"] as const) {
      await expect(reserve(await attempt("FAILED", at, { status })), status).rejects.toThrow(REFUSED);
    }
    await expect(reserve(await attempt("FAILED", at, { startedAt: null }))).rejects.toThrow(REFUSED);
    // another attempt of the same run does not borrow the mark
    const beside = await db.runStep.create({ data: { runId: good.runId, agentId: agents.get(own.companyId)!, stepIndex: 1, name: "t", status: "RUNNING", reasoning: "seed", startedAt: at } });
    await expect(reserve({ runId: good.runId, stepId: beside.id })).rejects.toThrow(REFUSED);
    await db.company.update({ where: { id: own.companyId }, data: { status: "PAUSED" } });
    await expect(reserve(good)).rejects.toThrow(REFUSED);
    await db.company.update({ where: { id: own.companyId }, data: { status: "ACTIVE" } });
    await expect(reserve(good)).resolves.toMatchObject({ state: "open" });
  });

  it("another tenant can neither reserve on it nor book it on itself", async () => {
    const good = await attempt("FAILED", at);
    await expect(reserve(good, { tenantId: other.tenantId }, "UTC", other.tenantId)).rejects.toThrow(REFUSED);
    expect(await db.spendHold.count({ where: { tenantId: other.tenantId } })).toBe(0);
    if (TEST_RUNTIME_DB_URL) await expect(reserve(good, {}, "UTC", other.tenantId)).rejects.toThrow();
  });

  describe("the turn counter takes a receipt in the same stand", () => {
    const LOOP_REFUSED = /invalid loop receipt/;
    const count = (runId: string, over: Partial<Prisma.RunLoopReceiptUncheckedCreateInput> = {}, zone = "UTC", tenant = own.tenantId) =>
      app.$transaction(async tx => {
        await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenant}, true), set_config('TimeZone', ${zone}, true)`;
        return tx.runLoopReceipt.create({ data: { tenantId: own.tenantId, runId, eventId: "1".repeat(64), binding: "a".repeat(64), kind: "turn", sequence: 1n,
          turns: 1n, agentMessages: 0n, maxTurns: 2n, maxAgentMessages: 1n, ...over } });
      }, { timeout: 30_000, maxWait: 30_000 });

    it.each(STATUSES)("a run on %s", async (status) => {
      const over = status === "FAILED" || status === "COMPLETED", works = status === "RUNNING";
      for (const [mark, taken] of [[null, works], [new Date(at.getTime() - 1), works], [at, works || over]] as const) {
        const asked = count((await attempt(status, mark)).runId);
        if (taken) await expect(asked, String(mark)).resolves.toMatchObject({ turns: 1n });
        else await expect(asked, String(mark)).rejects.toThrow(LOOP_REFUSED);
      }
      await expect(count((await attempt(status, at)).runId, {}, "Asia/Kolkata").then(() => true, () => false)).resolves.toBe(works || over);
    });

    it("a mark counts only while its attempt works, in an active company of the same tenant", async () => {
      for (const status of ["PENDING", "COMPLETED", "FAILED", "ROLLED_BACK"] as const) {
        await expect(count((await attempt("FAILED", at, { status })).runId), status).rejects.toThrow(LOOP_REFUSED);
      }
      const { runId } = await attempt("FAILED", at);
      await expect(count(runId, { tenantId: other.tenantId }, "UTC", other.tenantId)).rejects.toThrow(LOOP_REFUSED);
      await db.company.update({ where: { id: own.companyId }, data: { status: "PAUSED" } });
      await expect(count(runId)).rejects.toThrow(LOOP_REFUSED);
      await db.company.update({ where: { id: own.companyId }, data: { status: "ACTIVE" } });
      await expect(count(runId)).resolves.toMatchObject({ turns: 1n });
      // The counter goes on by one, under the same ceilings, up to them and never beyond; nothing is changed or taken back.
      const second = { eventId: "2".repeat(64), sequence: 2n, turns: 2n };
      await expect(count(runId, { ...second, maxTurns: 9n })).rejects.toThrow(/invalid loop predecessor/);
      await expect(count(runId, { ...second, turns: 1n, agentMessages: 1n })).rejects.toThrow(/invalid loop counters/);
      await expect(count(runId, second)).resolves.toMatchObject({ turns: 2n });
      await expect(count(runId, { eventId: "3".repeat(64), sequence: 3n, turns: 3n })).rejects.toThrow();
      const where = { runId };
      const as = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => app.$transaction(async tx => {
        await tx.$queryRaw`SELECT set_config('app.tenant_id', ${own.tenantId}, true)`;
        return work(tx);
      });
      await expect(as(tx => tx.runLoopReceipt.updateMany({ where, data: { turns: 1n } }))).rejects.toThrow(LOOP_REFUSED);
      await expect(as(tx => tx.runLoopReceipt.deleteMany({ where }))).rejects.toThrow(/retained loop receipt/);
    });
  });

  it("a reservation is closed once, also after the mark is gone", async () => {
    const good = await attempt("COMPLETED", at);
    const { callId } = await reserve(good);
    await db.runStep.update({ where: { id: good.stepId }, data: { status: "COMPLETED", rerunClaim: null } });
    await expect(reserve(good)).rejects.toThrow(REFUSED);
    const where = { tenantId_callId: { tenantId: own.tenantId, callId } };
    const settle = () => app.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.tenant_id', ${own.tenantId}, true)`;
      return tx.spendHold.update({ where, data: { state: "settled", actual: 3n, closedAt: new Date() } });
    });
    expect(await settle()).toMatchObject({ state: "settled", actual: 3n });
    await expect(settle()).rejects.toThrow(/invalid spend transition/);
  });
});
