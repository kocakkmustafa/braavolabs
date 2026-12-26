/**
 * BRA-456 BIL-01: a stuck computer step from the signed claim to the owner's phone and back, with
 * COMPUTER_STALL_EVENTS and the executor contract ON, on real PostgreSQL (owner and the restricted
 * aicos_app run). The push service and the store of the markers are synthetic; time passes by
 * moving the stored lease and dispatch time back.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "../../../__tests__/db/db-harness";
import { runWithTenant } from "../../../lib/tenant-context";

vi.mock("../../../lib/redis", () => ({ redis: {} }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));
// What the phone said, only where a case names it.
const phone = vi.hoisted(() => ({ said: undefined as string | null | undefined }));
vi.mock("../execution-gate", async original => {
  const real = await original<typeof import("../execution-gate")>();
  return { ...real, executionGrantsRequired: () => phone.said !== undefined || real.executionGrantsRequired(),
    assignmentConsent: async (...a: Parameters<typeof real.assignmentConsent>) => (phone.said !== undefined ? phone.said : real.assignmentConsent(...a)) };
});
bindEnvToTestDb();

const EXPO = "https://exp.host/--/api/v2/push/send";
const FLAGS = ["WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "COMPUTER_STALL_EVENTS"];
type Message = { to: string; title: string; body: string; data: Record<string, unknown> };

/** SET … EX … NX of the markers, and nothing else. */
function markers() {
  const held = new Map<string, string>();
  const set = vi.fn(async (key: string, value: string, ...rest: unknown[]) => {
    expect(rest[0]).toBe("EX");
    expect(rest[1]).toBeGreaterThan(3600);
    expect(rest[2]).toBe("NX");
    if (held.has(key)) return null;
    held.set(key, value);
    return "OK";
  });
  const get = vi.fn(async (key: string) => held.get(key) ?? null);
  return { held, set, get, store: { set, get } as never };
}

describe.skipIf(!hasTestDb)("a stuck computer step reaches its owner", () => {
  let db: ReturnType<typeof makeClient>;
  let seed: Seed, userId: string, token: string, base: string, secret: string;
  let server: ReturnType<ReturnType<typeof express>["listen"]> | undefined;
  const push = vi.fn();
  const realFetch = globalThis.fetch;
  // A round looks at every tenant, as in production, and other test files use this database at the same time: only what
  // goes to a phone of this case counts.
  const phones = new Set<string>();
  const beside: string[] = [];
  const sent = () => push.mock.calls.flatMap(([, init]) => JSON.parse(String((init as RequestInit).body)) as Message[]).filter(x => phones.has(x.to));

  beforeEach(async () => {
    for (const f of FLAGS) vi.stubEnv(f, "true");
    push.mockReset().mockImplementation(async () => Response.json({ data: [{ status: "ok", id: "fake" }] }));
    vi.stubGlobal("fetch", (url: unknown, init?: RequestInit) => (String(url) === EXPO ? push(url, init) : realFetch(url as string, init)));
    db = makeClient();
    seed = await seedTenant(db, "stall-notice");
    userId = randomUUID();
    token = `ExponentPushToken[${randomUUID()}]`;
    await person(userId, token, "tr");
    const { env } = await import("../../../config/env");
    secret = env.JWT_SECRET;
    const { executorRouter } = await import("../executor.router");
    const app = express();
    app.use(express.json());
    app.use("/executor/v1", executorRouter());
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/executor/v1`;
  }, 60_000);
  afterEach(async () => {
    phone.said = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    server?.close();
    await dropTenants(db, [seed.tenantId, ...beside.splice(0)]);
    await db.$disconnect();
  });

  async function person(id: string, pushToken: string, locale: string, of = seed) {
    const { tenantId, companyId } = of;
    await db.user.create({ data: { id, tenantId, email: `${id}@example.test`, role: "OWNER", emailVerifiedAt: new Date() } });
    await db.companyMember.create({ data: { tenantId, companyId, userId: id, role: "OWNER" } });
    const own = await import("../../../lib/pushOwnership");
    const actor = { userId: id, tenantId, pushSessionId: randomUUID() };
    await runWithTenant(tenantId, async () => {
      await own.createPushSession(actor, actor.pushSessionId, new Date(Date.now() + 120_000));
      await own.registerPushDevice(actor, { token: pushToken, platform: "ios", revision: 1, locale });
      if (of === seed) phones.add(pushToken);
    });
  }
  const call = async (method: string, path: string, body?: unknown, who = userId) => {
    const res = await fetch(base + path, { method, ...(body ? { body: JSON.stringify(body) } : {}), headers: {
      Authorization: `Bearer ${jwt.sign({ tenantId: seed.tenantId, userId: who, role: "OWNER" }, secret)}`, "Content-Type": "application/json" } });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  const round = async (m: ReturnType<typeof markers>) => (await import("../executor-stall-notice")).sweepStalls(m.store);

  /** One step a signed computer took: claimed, acknowledged and, if asked, handed its effect. */
  async function taken(dispatch: boolean, owner = userId, of = seed) {
    const { changeWorkSession, joinWorkSession, readWorkSession } = await import("../../../lib/work-session");
    const { tenantTx } = await import("../../../lib/db");
    const { statement, computerIdFor } = await import("../executor-contract");
    const x = await import("../executor-dispatch");
    const { tenantId, companyId, pipelineId } = of;
    const actor = { tenantId, userId: owner };
    const { sessionId } = await db.$transaction(tx => changeWorkSession(tx, actor, companyId));
    const { id: runId } = await db.$transaction(async tx => {
      await joinWorkSession(tx, actor, companyId, sessionId);
      return tx.run.create({ data: { tenantId, workspaceId: companyId, ownerUserId: owner, pipelineId, trigger: "manual", status: "PENDING" } });
    });
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    const attempt = new Date();
    const { id: stepId } = await db.runStep.create({ data: { runId, stepIndex: 0, name: "write", reasoning: "test", status: "RUNNING",
      startedAt: attempt, input: { text: "hello" } } });
    const revision = (await runWithTenant(tenantId, () => tenantTx(tx => readWorkSession(tx, actor, runId))))!.revision;
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
    const signed = async <T extends object>(body: T, text: string) => ({ ...body, signature: Buffer.from(await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(text))).toString("base64url") });
    const c = { computerId: computerIdFor(actor, publicKey), keyId: `desk-${randomUUID().slice(0, 8)}`, connectionId: randomUUID() };
    const enroll = { computerId: c.computerId, keyId: c.keyId, publicKey, issuedAtMs: Date.now() };
    expect(await x.enrollExecutor(actor, await signed(enroll, statement.enroll(actor, enroll)))).toBeTruthy();
    const binding = { ...actor, runId, stepId, attempt, sessionId, revision };
    const claim = { ...c, issuedAtMs: Date.now() };
    const assignmentId = (await x.claimAssignment(actor, binding, await signed(claim, statement.claim(binding, claim))))!;
    expect(assignmentId).toBeTruthy();
    const report = { ...c, assignmentId, sequence: 1, event: "running" as const, issuedAtMs: Date.now() };
    expect(await x.reportAssignment(actor, await signed(report, statement.report(actor, report)))).toBe(true);
    const effect = dispatch ? (await x.dispatchEffect(actor, assignmentId))! : null;
    if (dispatch) expect(effect).toBeTruthy();
    const settle = async () => {
      const body = { ...c, effectId: effect!.effectId, outcome: "succeeded" as const, resultHash: randomBytes(32).toString("hex"), issuedAtMs: Date.now() };
      return x.settleEffect(actor, await signed(body, statement.settle(actor, { ...body, assignmentId, effectHash: effect!.effectHash })));
    };
    /** The computer itself gives the step back. */
    const giveBack = async () => {
      const body = { ...c, assignmentId, sequence: 2, event: "end" as const, issuedAtMs: Date.now() };
      return x.reportAssignment(actor, await signed(body, statement.report(actor, body)));
    };
    /** The computer has been silent for this long. */
    const silentFor = (ms: number) => db.$transaction([
      db.$executeRaw`UPDATE execution_assignments SET expires_at = clock_timestamp() - ${ms} * interval '1 millisecond' WHERE id = ${assignmentId}::uuid`,
      db.$executeRaw`UPDATE execution_effects SET dispatched_at = clock_timestamp() - ${ms + 15_000} * interval '1 millisecond' WHERE assignment_id = ${assignmentId}::uuid`,
    ]);
    return { runId, stepId, assignmentId, computerId: c.computerId, effect, settle, giveBack, silentFor };
  }

  it("tells the owner once, ends the lapsed lease, lets the owner give the effect up, and is gone", async () => {
    const other = randomUUID();
    await person(other, `ExponentPushToken[${randomUUID()}]`, "en");
    const s = await taken(true);
    const m = markers();
    // At work: nobody hears anything.
    await round(m); await round(m);
    expect(sent()).toEqual([]);

    await s.silentFor(20_000);
    await round(m);
    expect(sent(), "a round must pass before it is announced").toEqual([]);
    await round(m);
    expect(sent()).toEqual([expect.objectContaining({ to: token, title: "Bir bilgisayar adımı takıldı",
      body: expect.stringContaining("bilinmiyor"), data: { v: 1, kind: "run", id: s.runId } })]);
    await round(m); await round(m);
    expect(sent()).toHaveLength(1);

    const read = async () => (await call("GET", "/stalls")).body.stalls as Array<Record<string, any>>;
    expect(await read()).toMatchObject([{ kind: "computer_silent", endedReason: null, abandonable: false, effectId: s.effect!.effectId }]);
    const up = (hash = s.effect!.effectHash, who = userId) => call("POST", `/effects/${s.effect!.effectId}/abandon`, { effectHash: hash }, who);
    expect((await up()).status, "the computer may still settle").toBe(409);

    // The worker has given up long ago: the lease ends, the effect stays unknown.
    await s.silentFor(11 * 60_000);
    await round(m); await round(m);
    expect(await db.executionAssignment.findUnique({ where: { id: s.assignmentId } })).toMatchObject({ ended: true });
    expect(await db.executionEffect.findUnique({ where: { id: s.effect!.effectId } })).toMatchObject({ settledAt: null, outcome: null });
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, action: "executor.lease_ended", resourceId: s.assignmentId } })).toBe(1);
    expect(sent(), "the new kind of the same stall is no second notice").toHaveLength(1);
    expect(await read()).toMatchObject([{ kind: "return_unsettled", endedReason: "lease", abandonable: true }]);
    expect((await call("GET", "/stalls", undefined, other)).body.stalls).toEqual([]);

    expect((await up("0".repeat(64))).status).toBe(409);
    expect((await up(undefined, other)).status).toBe(409);
    expect(await up()).toMatchObject({ status: 200, body: { status: "abandoned" } });
    expect(await read()).toEqual([]);
    await round(m);
    expect(sent()).toHaveLength(1);
  }, 60_000);

  it("a result that arrives after the lease was ended still counts", async () => {
    const s = await taken(true);
    await s.silentFor(11 * 60_000);
    await round(markers());
    expect(await db.executionAssignment.findUnique({ where: { id: s.assignmentId } })).toMatchObject({ ended: true });
    expect(await s.settle()).toMatchObject({ status: "settled", outcome: "succeeded" });
    expect((await call("GET", "/stalls")).body.stalls).toEqual([]);
    expect(await db.executionAssignment.findUnique({ where: { id: s.assignmentId } }), "the first reason stays").toMatchObject({ endedReason: "lease" });
  }, 60_000);

  it("says why each step ended, keeps the first reason, and names none for an older row", async () => {
    type Taken = { assignmentId: string };
    const reason = async (s: Taken) => {
      const row = await db.executionAssignment.findUniqueOrThrow({ where: { id: s.assignmentId } });
      expect(row.ended).toBe(row.endedReason !== null);
      return row.endedReason;
    };
    const stall = async (s: Taken) => ((await call("GET", "/stalls")).body.stalls as Array<Record<string, any>>)
      .find(x => x.assignmentId === s.assignmentId);
    const takeAway = async (s: { computerId: string }) =>
      expect(await (await import("../executor-dispatch")).revokeExecutor({ tenantId: seed.tenantId, userId }, s.computerId)).toBe("revoked");

    const back = await taken(true);
    expect(await reason(back)).toBeNull();
    expect(await back.giveBack()).toBe(true);
    expect(await reason(back)).toBe("computer");
    expect(await stall(back)).toMatchObject({ kind: "return_unsettled", endedReason: "computer" });
    // Taking the computer away afterwards changes the kind, not the reason.
    await takeAway(back);
    expect(await stall(back)).toMatchObject({ kind: "takeover_unsettled", endedReason: "computer" });

    const done = await taken(true);
    expect(await done.settle()).toMatchObject({ status: "settled" });
    expect(await reason(done)).toBe("settled");
    expect(await done.giveBack(), "an ended step takes no other reason").toBe(false);
    expect(await reason(done)).toBe("settled");

    const away = await taken(true);
    await takeAway(away);
    expect(await reason(away)).toBe("revoked");
    expect(await stall(away)).toMatchObject({ kind: "takeover_unsettled", endedReason: "revoked" });

    const run = await taken(true);
    await db.run.update({ where: { id: run.runId }, data: { status: "CANCELLED" } });
    expect(await reason(run)).toBe("run");
    expect(await stall(run)).toMatchObject({ kind: "return_unsettled", endedReason: "run" });

    const step = await taken(true);
    await db.runStep.update({ where: { id: step.stepId }, data: { status: "FAILED" } });
    expect(await reason(step)).toBe("step");

    // An API that knew no reason wrote only the flag.
    const old = await taken(true);
    await db.executionAssignment.update({ where: { id: old.assignmentId }, data: { ended: true } });
    expect(await stall(old)).toMatchObject({ kind: "return_unsettled", endedReason: null });
  }, 60_000);

  it("says that nothing was done while nothing was handed out, and never ends such a lease", async () => {
    const s = await taken(false);
    await s.silentFor(11 * 60_000);
    const m = markers();
    await round(m); await round(m);
    expect(sent()).toEqual([expect.objectContaining({ body: expect.stringContaining("hiçbir işlem yapılmadan") })]);
    expect(await db.executionAssignment.findUnique({ where: { id: s.assignmentId } })).toMatchObject({ ended: false });
  }, 60_000);

  it("stays quiet about old stalls, for a person who turned notices off, and while the marker store does not answer", async () => {
    const old = await taken(true);
    await old.silentFor(2 * 60 * 60_000);
    const m = markers();
    await round(m); await round(m);
    expect(sent()).toEqual([]);
    expect((await call("GET", "/stalls")).body.stalls).toHaveLength(1); // still on the screen

    const fresh = await taken(false);
    await fresh.silentFor(20_000);
    const { sweepStalls } = await import("../executor-stall-notice");
    const down = { set: vi.fn(async () => { throw new Error("no store"); }), get: vi.fn(async () => { throw new Error("no store"); }) } as never;
    await sweepStalls(down); await sweepStalls(down);
    expect(sent()).toEqual([]);
    await round(m);
    expect(sent()).toHaveLength(1);

    push.mockClear();
    await db.notificationPref.upsert({ where: { userId }, create: { userId, risks: false }, update: { risks: false } });
    const third = await taken(false);
    await third.silentFor(20_000);
    await round(m); await round(m);
    expect(sent()).toEqual([]);
  }, 60_000);

  it("announces it when the marker was written only after the wait for the store was over, and once", async () => {
    // Another file's stuck step in the same database, which a round can meet first: it must not use up the late write of this one.
    const others = await seedTenant(db, "stall-beside");
    beside.push(others.tenantId);
    const them = randomUUID();
    await person(them, `ExponentPushToken[${randomUUID()}]`, "en", others);
    await (await taken(true, them, others)).silentFor(20_000);
    const s = await taken(true);
    await s.silentFor(20_000);
    const m = markers();
    const mine = "computer-stall:told:" + s.assignmentId + ":unknown";
    const [late, read] = [m.set.getMockImplementation()!, m.get.getMockImplementation()!];
    let [writes, reads] = [0, 0];
    // The test itself lets the write through: a fixed delay was over too early on a busy machine.
    let write!: () => void;
    const held = new Promise<void>(done => { write = done; });
    m.set.mockImplementation((...a) => (a[0] === mine && !writes++ ? held.then(() => late(...a)) : late(...a)));
    m.get.mockImplementation(async key => (key === mine && !reads++ ? null : read(key)));
    await round(m); await round(m);
    expect(sent()).toEqual([]);
    expect([writes, reads]).toEqual([1, 1]);
    write();
    await vi.waitFor(() => expect(m.held.has(mine)).toBe(true));
    await round(m); await round(m);
    expect(sent()).toHaveLength(1);
    // A step that another process announced stays quiet here.
    const theirs = await taken(true);
    await theirs.silentFor(20_000);
    m.held.set(`computer-stall:told:${theirs.assignmentId}:unknown`, randomUUID());
    await round(m); await round(m);
    expect(sent()).toHaveLength(1);
  }, 60_000);

  it.each([["used", "bilinmiyor"], [null, "bilinmiyor"], ["open", "hiçbir işlem yapılmadan"], ["declined", null], ["stopped", null], ["expired", null]] as const)(
    "with the phone's approval %s it says what is really known", async (consent, words) => {
    const s = await taken(true);
    await s.silentFor(20_000);
    phone.said = consent;
    const m = markers();
    await round(m); await round(m); await round(m);
    expect(sent().map(x => x.body)).toEqual(words ? [expect.stringContaining(words)] : []);
  }, 60_000);

  it("does not bring up old steps again when their computer is taken away", async () => {
    const s = await taken(true);
    await s.silentFor(3 * 60 * 60_000);
    await db.$executeRaw`UPDATE execution_assignments SET ended = true WHERE id = ${s.assignmentId}::uuid`;
    await db.$executeRaw`UPDATE execution_effects SET dispatched_at = clock_timestamp() - interval '40 minutes' WHERE assignment_id = ${s.assignmentId}::uuid`;
    const { announceStalls } = await import("../executor-stall-notice");
    const stalls = await import("../executor-stall");
    const { tenantId } = seed;
    const [found] = (await runWithTenant(tenantId, () => stalls.readStalls({ tenantId, userId })))!.stalls;
    const m = markers();
    const old = vi.spyOn(stalls, "readStalls").mockResolvedValue({ observedAt: "", pollMs: 1, truncated: false,
      stalls: [{ ...found, since: new Date().toISOString(), attempt: new Date(Date.now() - 3 * 60 * 60_000).toISOString() }] });
    await runWithTenant(tenantId, () => announceStalls(tenantId, new Date(), new Set([found.id]), m.store));
    expect(old).toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  }, 60_000);

  it("opens the run that asked, for an action an agent asked for, and nothing that is not the person's own", async () => {
    const { tenantId, companyId, pipelineId } = seed;
    const other = randomUUID();
    await person(other, `ExponentPushToken[${randomUUID()}]`, "en");
    const stuck = async (id: string, owner: string, input: object) => {
      await db.run.create({ data: { id, tenantId, workspaceId: companyId, ownerUserId: owner, pipelineId, trigger: "manual", status: "RUNNING", input } });
      const attempt = new Date();
      const step = await db.runStep.create({ data: { runId: id, stepIndex: 0, name: "act", reasoning: "test", status: "RUNNING", startedAt: attempt } });
      await db.executionAssignment.create({ data: { tenantId, userId, runId: id, stepId: step.id, attempt, sessionId: randomUUID(), revision: 1n,
        computerId: randomUUID(), connectionId: randomUUID(), sequence: 1n, expiresAt: new Date(Date.now() - 20_000), ended: true,
        effect: { create: { tenantId, effectHash: randomBytes(32).toString("hex"), dispatchedAt: new Date(Date.now() - 30_000) } } } });
    };
    await stuck(`pca_${randomUUID()}`, userId, { computerAction: { v: 1, parentRunId: "parent-1", parentStepId: "s", parentAttemptMs: 1, computerId: null, window: null } });
    await stuck(randomUUID(), other, {}); // the run has another owner by now
    const m = markers();
    await round(m); await round(m);
    expect(sent().map(x => [x.to, x.data])).toEqual([[token, { v: 1, kind: "run", id: "parent-1" }]]);
  }, 60_000);

  it("does nothing while the switch is off", async () => {
    vi.stubEnv("COMPUTER_STALL_EVENTS", "false");
    const s = await taken(true);
    await s.silentFor(11 * 60_000);
    const m = markers();
    await round(m); await round(m);
    expect(push).not.toHaveBeenCalled();
    expect(m.set).not.toHaveBeenCalled();
    expect(await db.executionAssignment.findUnique({ where: { id: s.assignmentId } })).toMatchObject({ ended: false });
    expect((await call("GET", "/stalls")).status).toBe(404);
  }, 60_000);
});
