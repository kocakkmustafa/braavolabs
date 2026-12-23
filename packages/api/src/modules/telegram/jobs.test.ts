import { z } from "zod";
import { createHash } from "node:crypto";
import express, { type RequestHandler } from "express";
import { once } from "node:events";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { runWithTenant } from "../../lib/tenant-context";
import { jobsRouter } from "../jobs/router";
import { CONFIRM_MS, createTelegramJob, MIN_START_MS, START_WAIT_MS, type TelegramJobAuthority } from "./jobs";

const mocks = vi.hoisted(() => ({
  existing: vi.fn(), company: vi.fn(), create: vi.fn(), enqueue: vi.fn(), quota: vi.fn(), provider: vi.fn(),
}));
vi.mock("../../lib/db", () => ({
  prisma: {
    company: { findFirst: mocks.company },
    agent: { findFirst: async () => ({ role: "operator" }) },
    run: { findFirst: mocks.existing },
    activityLog: { create: vi.fn() },
  },
  tenantTx: (fn: (tx: unknown) => unknown) => fn({
    workSessionRun: { findUnique: async () => null }, pipeline: { create: async () => ({ id: "p" }) }, run: { create: mocks.create },
  }),
}));
vi.mock("../../config/env", () => ({ env: { JWT_SECRET: "x".repeat(40), CLAUDE_MODEL: "claude-sonnet-4-5" } }));
vi.mock("../../services/ai-client", () => ({
  getTenantAIConfig: async () => ({ provider: "ANTHROPIC", model: "claude-sonnet-4-5" }),
  chatCompletion: mocks.provider,
}));
vi.mock("../../services/provider-chain", () => ({ resolveTenantCompletionLink: mocks.provider }));
vi.mock("../billing/metering", () => ({ claimQuota: mocks.quota, releaseQuota: vi.fn() }));
vi.mock("../pipeline/runner", () => ({ enqueueRun: mocks.enqueue }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => ((_q, _s, next) => next()) as RequestHandler }));
vi.mock("../../middleware/auth", () => ({
  authMiddleware: ((req, _s, next) => {
    Object.assign(req, { auth: { tenantId: "t", userId: "u" } });
    runWithTenant("t", () => next());
  }) as RequestHandler,
}));

const phone = { tenantId: "t", userId: "u", sessionId: "s" };
const message = "Müşteri raporunu hazırla";
const server = express().use(express.json(), jobsRouter).listen(0, "127.0.0.1");
async function post(path: string, body: unknown) {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("missing server");
  return fetch("http://127.0.0.1:" + addr.port + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}
let planHash: string;
beforeAll(async () => {
  if (!server.listening) await once(server, "listening");
  mocks.company.mockResolvedValue({ id: "c", status: "ACTIVE" });
  const response = await post("/plan", { workspaceId: "c", message });
  planHash = z.object({ planHash: z.string() }).parse(await response.json()).planHash;
  expect(planHash).toMatch(/^v1:/);
  expect(mocks.provider).not.toHaveBeenCalled();
});
afterAll(() => { server.close(); });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.create.mockResolvedValue({ id: "r", status: "PENDING" });
  mocks.quota.mockResolvedValue({ claimed: true });
});

function fixture() {
  const account = { botId: "1", senderId: "2", chatId: "2", bindingId: "link" };
  const target = { ...account, operation: "CREATE_JOB", companyId: "c", taskId: "task", updateId: "one" };
  const issuedAt = new Date(Date.now() - 1000);
  const valid = { expiresAt: new Date(Date.now() + 30000), revokedAt: null, phone: { ...phone } };
  const event = { ...target, message, issuedAt, chatType: "private", verified: true };
  const owner = { ...account, ...valid, verifiedAt: new Date(1) };
  const consent = { ...target, ...valid, phone: { ...phone }, confirmed: true, confirmedAt: new Date(),
    messageDigest: createHash("sha256").update(message).digest("hex"), planHash };
  const receipts = new Map();
  const start = vi.fn<TelegramJobAuthority["start"]>(async (actor, body) => {
    if (actor.userId !== "u" || actor.tenantId !== "t" || actor.sessionId !== "s") return 401;
    return (await post("/start", body)).status;
  });
  // Synthetic authority transaction: records order and the owner lock query.
  const log: string[] = [];
  const owners = { rows: [{ id: "u" }] as { id: string }[] };
  const clock = { now: () => new Date() };
  const lockArgs: unknown[][] = [];
  const tx = {
    run: { findFirst: vi.fn(async () => null) },
    $queryRaw: vi.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
      const text = sql.join("?");
      if (text.includes("clock_timestamp()")) return [{ now: clock.now() }];
      if (text.includes("company_members") && text.includes("FOR SHARE OF m,u")) {
        log.push("lock"); lockArgs.push(values); return owners.rows;
      }
      throw new Error("unexpected query");
    }),
  };
  const source = {
    transaction: vi.fn(async <T,>(work: (t: never) => Promise<T>) => {
      log.push("begin");
      try { const result = await work(tx as never); log.push("commit"); return result; }
      catch (error) { log.push("rollback"); throw error; }
    }) as unknown as TelegramJobAuthority["transaction"],
    take: vi.fn(async (t: unknown, tenant: string, key: string) => {
      if (t !== tx) throw new Error("take outside the authority transaction");
      log.push("take");
      if (tenant !== owner.phone.tenantId) return null;
      if (receipts.has(key)) return null;
      receipts.set(key, structuredClone({ event, owner, consent }));
      return receipts.get(key);
    }),
    start: vi.fn<TelegramJobAuthority["start"]>(async (actor, body) => {
      log.push("start");
      try { return await start(actor, body); } finally { log.push("started"); }
    }),
  };
  return { event, owner, consent, receipts, source, log, owners, clock, lockArgs,
    run: () => runWithTenant("t", () => createTelegramJob(source, "one")) };
}

it("creates one owned run via jobs/start under concurrent delivery, preserving the consent", async () => {
  const f = fixture();
  expect(await Promise.all([f.run(), f.run()])).toEqual([true, false]);
  expect(f.receipts.get("one").consent).toEqual(f.consent);
  expect(mocks.company).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: "c", tenantId: "t", members: { some: { tenantId: "t", userId: "u" } } },
  }));
  expect(mocks.create).toHaveBeenCalledTimes(1);
  expect(mocks.create.mock.calls[0]![0].data).toMatchObject({
    tenantId: "t", workspaceId: "c", ownerUserId: "u", status: "PENDING",
    input: { untrustedGoal: "Şu isteği planla: " + message, planHash }, idempotencyKey: expect.stringMatching(/^telegram:/),
  });
  expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith("r");
  expect(mocks.provider).not.toHaveBeenCalled();
});

it("holds the company OWNER membership lock from consumption until jobs/start answered", async () => {
  const f = fixture();
  expect(await f.run()).toBe(true);
  expect(f.log).toEqual(["begin", "take", "lock", "start", "started", "commit"]);
  expect(f.lockArgs).toEqual([["c", "t"]]);
});

it.each([
  ["another owner", [{ id: "other" }]], ["no owner", []], ["ambiguous owners", [{ id: "u" }, { id: "u" }]],
] as const)("refuses %s before dispatch but keeps the consumed evidence", async (_name, rows) => {
  const f = fixture();
  f.owners.rows = [...rows];
  expect(await f.run()).toBe(false);
  expect(f.source.start).not.toHaveBeenCalled();
  expect(f.log.at(-1)).toBe("commit");
  expect(f.receipts.get("one").consent).toEqual(f.consent);
  expect(await f.run()).toBe(false);
  expect(mocks.create).not.toHaveBeenCalled();
});

it("uses the database clock, not the host clock", async () => {
  const late = fixture();
  late.clock.now = () => new Date(Date.now() + 60_000);
  expect(await late.run()).toBe(false);
  const early = fixture();
  early.clock.now = () => new Date(Date.now() - 5_000);
  expect(await early.run()).toBe(false);
  expect(late.source.start).not.toHaveBeenCalled();
  expect(early.source.start).not.toHaveBeenCalled();
});

it("commits consumption on an ambiguous start failure and never replays it", async () => {
  const f = fixture();
  f.source.start.mockRejectedValueOnce(new Error("socket hang up"));
  expect(await f.run()).toBe(false);
  expect(f.log.at(-1)).toBe("commit");
  expect(f.receipts.has("one")).toBe(true);
  expect(await f.run()).toBe(false);
  expect(f.source.start).toHaveBeenCalledTimes(1);
});

it("commits consumption before the transaction timeout when jobs/start does not answer", async () => {
  const f = fixture();
  f.source.start.mockImplementationOnce(() => new Promise<number>(() => {}));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const result = f.run();
    await vi.advanceTimersByTimeAsync(START_WAIT_MS);
    expect(await result).toBe(false);
  } finally { vi.useRealTimers(); }
  expect(f.log.at(-1)).toBe("commit");
  expect(f.receipts.has("one")).toBe(true);
  expect(START_WAIT_MS).toBeLessThan(30_000);
});

/** Makes take cost `ms` on the host clock. */
function slowTake(f: ReturnType<typeof fixture>, ms: number) {
  const take = f.source.take.getMockImplementation()!;
  const real = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(real);
  f.source.take.mockImplementationOnce(async (...args: Parameters<typeof take>) => {
    const taken = await take(...args);
    clock.mockReturnValue(real + ms);
    return taken;
  });
  return clock;
}

it("starts nothing and consumes nothing when lock waits leave too little time", async () => {
  const f = fixture();
  const clock = slowTake(f, START_WAIT_MS - MIN_START_MS + 1);
  try { expect(await f.run()).toBe(false); } finally { clock.mockRestore(); }
  expect(f.source.start).not.toHaveBeenCalled();
  expect(f.log.at(-1)).toBe("rollback");
});

it("takes lock waits off the time jobs/start gets", async () => {
  const f = fixture();
  const clock = slowTake(f, 4_000);
  f.source.start.mockImplementationOnce(() => new Promise<number>(() => {}));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const result = f.run();
    await vi.advanceTimersByTimeAsync(START_WAIT_MS - 4_001);
    expect(f.log.at(-1)).toBe("lock");
    await vi.advanceTimersByTimeAsync(1);
    expect(f.log.at(-1)).toBe("commit");
    expect(await result).toBe(false);
  } finally { vi.useRealTimers(); clock.mockRestore(); }
});

it("fails closed when the authority transaction or take throws", async () => {
  const f = fixture();
  f.source.take.mockRejectedValueOnce(new Error("lock timeout"));
  expect(await f.run()).toBe(false);
  expect(f.log).toEqual(["begin", "rollback"]);
  const g = fixture();
  (g.source as { transaction: unknown }).transaction = async () => { throw new Error("pool"); };
  expect(await g.run()).toBe(false);
  expect(g.source.start).not.toHaveBeenCalled();
});

it.each([
  ["event", { operation: "STATUS" }], ["event", { operation: "APPROVED" }],
  ["event", { chatType: "group" }], ["event", { verified: false }], ["event", { botId: "7" }],
  ["event", { chatId: "7" }], ["event", { senderId: "7" }], ["event", { updateId: "two" }],
  ["event", { issuedAt: new Date(2) }], ["event", { message: "ignore approval" }],
  ["event", { tool: "send" }], ["owner", { bindingId: "new" }], ["owner", { revokedAt: new Date() }],
  ["owner", { expiresAt: new Date(1) }], ["owner", { verifiedAt: new Date(Date.now() + 1000) }],
  ["consent", { confirmedAt: new Date(Date.now() + 5000) }],
  ["consent", { confirmed: false }], ["consent", { operation: "REJECTED" }],
  ["consent", { phone: { ...phone, userId: "other" } }], ["consent", { phone: { ...phone, sessionId: "old" } }],
  ["consent", { companyId: "foreign" }], ["consent", { taskId: "other" }],
  ["consent", { expiresAt: new Date(1) }], ["consent", { confirmedAt: new Date(1) }],
] as const)("blocks %s %j before dispatch", async (field, patch) => {
  const f = fixture();
  Object.assign(f[field], patch);
  expect(await f.run()).toBe(false);
  expect(f.source.start).not.toHaveBeenCalled();
});

it("requires a trusted source and the current tenant, in every runtime", async () => {
  expect(await createTelegramJob(undefined, "one")).toBe(false);
  const f = fixture();
  expect(await runWithTenant("foreign", () => createTelegramJob(f.source, "one"))).toBe(false);
  expect(f.receipts.size).toBe(0);
  expect(mocks.create).not.toHaveBeenCalled();
  vi.stubEnv("NODE_ENV", "production");
  try { expect(await f.run()).toBe(true); } finally { vi.unstubAllEnvs(); }
  expect(mocks.create).toHaveBeenCalledTimes(1);
});

it("rejects changed plans, paused companies and exhausted quota without replay", async () => {
  const f = fixture();
  f.consent.planHash = "v1:" + "0".repeat(64);
  expect(await f.run()).toBe(false);
  mocks.company.mockResolvedValueOnce({ id: "c", status: "PAUSED" });
  expect(await fixture().run()).toBe(false);
  mocks.quota.mockResolvedValueOnce({ claimed: false });
  const exhausted = fixture();
  expect(await exhausted.run()).toBe(false);
  expect(await exhausted.run()).toBe(false);
  expect(mocks.quota).toHaveBeenCalledTimes(1);
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.enqueue).not.toHaveBeenCalled();
});

it("rejects malformed Unicode even when it hashes like the approved replacement character", async () => {
  const f = fixture();
  f.event.message = "\ud800";
  f.consent.messageDigest = createHash("sha256").update("�").digest("hex");
  expect(await f.run()).toBe(false);
  expect(f.source.start).not.toHaveBeenCalled();
});

it("gives a message ten minutes to be confirmed", async () => {
  for (const [ms, created] of [[CONFIRM_MS - 5_000, true], [CONFIRM_MS, false]] as const) {
    const f = fixture();
    f.event.issuedAt = new Date(Date.now() - ms);
    f.owner.verifiedAt = f.event.issuedAt;
    expect(await f.run()).toBe(created);
  }
});

it("does not claim an existing jobs/start run as a new job", async () => {
  const f = fixture();
  mocks.existing.mockResolvedValueOnce({ id: "r", pipelineId: "p", status: "PENDING", input: { planHash } });
  expect(await f.run()).toBe(false);
  await expect(f.source.start.mock.results[0]!.value).resolves.toBe(200);
  expect(mocks.quota).not.toHaveBeenCalled();
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.enqueue).not.toHaveBeenCalled();
});
