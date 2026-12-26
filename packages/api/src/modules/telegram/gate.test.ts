import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signedApproval } from "@braavo/core";
import { runWithTenant } from "../../lib/tenant-context";
import { canonicalAction, computeActionHash } from "../approval/exact-action";
import { telegramGate, type TelegramAuthority } from "./gate";

const drop = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../agent/approval-frame-store", () => ({ dropFrame: drop }));
vi.mock("../../lib/redis", () => ({ redis: { get: async () => null } }));
vi.mock("../relay/bus", () => ({ relayHostEnd: () => "end" }));
vi.mock("../relay/registry-store", () => ({ createRedisRegistryStore: () => ({
  load: async () => ({ tenantId: "t", userId: "u", status: "active", sessionId: "r", surface: "cli" }),
}) }));
vi.mock("../approval/grant-clock", () => ({ grantClockIn: async tx => new Date(tx.time) }));

beforeEach(() => {
  for (const flag of ["PAIRED_PHONE_DECISIONS", "PAIRING_PASSWORD_SESSIONS", "PAIRED_APPROVAL_OUTBOX",
    "EXACT_ACTION_APPROVAL"]) vi.stubEnv(flag, "true");
});
afterEach(() => vi.unstubAllEnvs());

const approvalId = "p16_00000000-0000-0000-0000-000000000000";
const now = 100000;
const original = { tenantId: "t", runId: "run", type: "SPEND", toolName: "test", amountUsd: 1, input: null } as const;
const phone = { tenantId: "t", userId: "u", sessionId: "phone" };
const ids = { botId: "5", senderId: "6", chatId: "6", bindingId: "link" };
const details = { nonce: "a".repeat(32), deviceId: "device", keyId: "key" };

async function fixture(operation: "STATUS" | "APPROVED" | "REJECTED" = "STATUS", input: unknown = null, toolName = "test") {
  const action = { ...original, input, toolName };
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex");
  const event = { ...ids, updateId: "one", approvalId, chatType: "private" as const, issuedAt: new Date(now), operation };
  const owner = { ...ids, phone: { ...phone }, verifiedAt: new Date(1), expiresAt: new Date(now + 50000), revokedAt: null };
  const binding = { approvalId, recipientUserId: "u", tenantId: "t", phoneSessionId: "phone", ownerSessionId: "owner",
    publicKey, companyId: "c", pipelineId: "p", localActionId: "act", runId: "run", actionHash: computeActionHash(action), claimedAt: new Date(2),
    expiresAt: new Date(now + 90000), surface: "cli", relaySessionId: "r", revokedAt: null };
  let used = false;
  const outcomes: string[] = [];
  const state: { current: unknown } = { current: undefined };
  const tx = {
    time: now, live: true, delay: 0, committed: false,
    pairedApproval: { findFirst: async () => binding },
    async $queryRaw(sql: TemplateStringsArray) {
      const q = sql.join("?");
      if (q.includes("FOR UPDATE")) return [{ approval_id: approvalId }];
      if (q.includes("lock_paired_grant")) return [{ live: this.live && !this.committed }];
      if (q.includes("review_json")) return [{ review: canonicalAction(action), ...details }];
      if (q.includes("commit_signed_paired_decision")) {
        this.time += this.delay;
        this.committed = true;
        return [{ committed: true }];
      }
      throw new Error("unexpected query");
    },
  };
  const source: TelegramAuthority = {
    async transaction(fn) {
      const before = tx.committed;
      const [spent, settled] = [used, outcomes.length];
      try { return await fn(tx as never); } catch (error) {
        tx.committed = before; used = spent; outcomes.length = settled;
        throw error;
      }
    },
    async peek() { return used ? null : { approvalId, operation, userId: "u", sessionId: "phone" }; },
    async settle(_tx, _id, outcome) { outcomes.push(outcome); },
    async hold(_tx, userId) { return userId === "u"; },
    async take() {
      if (used) return null;
      used = true;
      return { event, owner };
    },
    async current(t, bindingId) {
      if (t !== (tx as never) || bindingId !== owner.bindingId) return null;
      return (state.current === undefined ? structuredClone(owner) : state.current) as never;
    },
  };
  async function sign(decision: "APPROVED" | "REJECTED", changes = {}) {
    const payload = { ...phone, sessionId: "owner", ...details, runId: "run", approvalId,
      actionId: "act", actionHash: binding.actionHash, expiresAtMs: binding.expiresAt.getTime(), decision, ...changes };
    const bytes = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey,
      Buffer.from(signedApproval.signingInput(payload)!));
    return { confirmed: true, decision, envelope: { protocol: "braavo.signed-approval", version: 1,
      algorithm: "ES256", payload, signature: Buffer.from(bytes).toString("base64url") } };
  }
  return { event, owner, tx, sign, source, state, outcomes, run: (choice?: unknown, actor = phone, shows?: string) =>
    runWithTenant("t", () => telegramGate(source, "one", choice === undefined ? undefined : { actor, choice, shows })) };
}

it("returns only pending status once", async () => {
  const f = await fixture();
  expect(await f.run()).toMatchObject({ status: "PENDING" });
  expect(await f.run()).toBeNull();
  expect(f.outcomes).toEqual(["status_pending"]);
  expect(f.tx.committed).toBe(false);
});
it.each(["APPROVED", "REJECTED"] as const)("requires the signed %s grant", async decision => {
  const f = await fixture(decision);
  const choice = await f.sign(decision);
  expect(await f.run(choice)).toMatchObject({ status: decision, approvalId, actionHash: expect.stringMatching(/^v1:/) });
  expect(f.tx.committed).toBe(true);
  expect(await f.run(choice)).toBeNull();
  expect(f.outcomes).toEqual([decision.toLowerCase()]);
});
it.each([{ senderId: "7" }, { chatId: "7" }, { botId: "7" }, { chatType: "group" }, { bindingId: "old" },
  { updateId: "two" }, { username: "u" }, { message: "yes" }, { issuedAt: new Date(now + 1) },
  { issuedAt: new Date(now - 60000) }])("hides status for %j", async patch => {
  const f = await fixture();
  Object.assign(f.event, patch);
  expect(await f.run()).toBeNull();
});
it.each([{ revokedAt: new Date() }, { expiresAt: new Date(now) }, { verifiedAt: new Date(now + 1) },
  ...["tenantId", "userId"].map(field => ({ phone: { ...phone, [field]: "other" } }))])(
  "rejects invalid owner %j", async patch => {
    const f = await fixture("APPROVED");
    Object.assign(f.owner, patch);
    expect(await f.run(await f.sign("APPROVED"))).toBeNull();
    expect(f.tx.committed).toBe(false);
  });
it.each(["message", "missing", "unconfirmed", "nonce", "opposite", "expired", "inactive", "off", "unavailable"])(
  "fails closed for %s", async scenario => {
    const f = await fixture("APPROVED");
    let choice: unknown = await f.sign("APPROVED");
    if (scenario === "message") choice = { username: "u", message: "approve" };
    if (scenario === "missing") choice = undefined;
    if (scenario === "unconfirmed") Object.assign(choice as object, { confirmed: false });
    if (scenario === "nonce") choice = await f.sign("APPROVED", { nonce: "b".repeat(32) });
    if (scenario === "opposite") choice = { ...await f.sign("REJECTED"), decision: "APPROVED" };
    if (scenario === "expired") f.tx.delay = 50000;
    if (scenario === "inactive") f.tx.live = false;
    if (scenario === "off") vi.stubEnv("PAIRED_PHONE_DECISIONS", "false");
    if (scenario === "unavailable") f.source.take = async () => { throw new Error("offline"); };
    expect(await f.run(choice)).toBeNull();
    expect(f.tx.committed).toBe(false);
  });

it.each([
  ["computer.input.v1", "run.executor.effect.v1"], ["computer.command.v1", "run.executor.effect.v1"], ["computer.click.v1", "computer.click.v1"],
])("a yes to %s counts only from a phone that names it, also in a list", async (kind, toolName) => {
  drop.mockClear();
  const click = kind === toolName, input = click ? { op: "click" } : { op: "execute", review: { kind } };
  const other = kind === "computer.input.v1" ? "computer.command.v1" : "computer.input.v1";
  for (const shows of [undefined, "", other, kind + "0"]) {
    const f = await fixture("APPROVED", input, toolName);
    expect(await f.run(await f.sign("APPROVED"), phone, shows), String(shows)).toBeNull();
    expect(f.tx.committed).toBe(false);
  }
  const no = await fixture("REJECTED", input, toolName);
  expect(await no.run(await no.sign("REJECTED"))).toMatchObject({ status: "REJECTED" });
  for (const shows of [kind, other + ", " + kind]) {
    const f = await fixture("APPROVED", input, toolName);
    expect(await f.run(await f.sign("APPROVED"), phone, shows), shows).toMatchObject({ status: "APPROVED" });
  }
  // A decided click drops its picture, whichever way it was decided.
  await vi.waitFor(() => expect(drop.mock.calls).toEqual(click ? Array(3).fill(["t", approvalId]) : []));
});

it("the route hands on what the phone says it shows: a readable review is allowed with its name in the list, never without", async () => {
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  let source: TelegramAuthority | undefined;
  vi.doMock("./gate-store", () => ({ telegramGateStore: () => source }));
  vi.doMock("../../lib/db", () => ({ prisma: {}, tenantTx: async () => null }));
  vi.doMock("../../lib/device-credential-store", () => ({ pairingAuthority: () => async () => null }));
  vi.doMock("../auth/pairing-sessions", () => ({
    bindPairingRequest: async (map: WeakMap<object, unknown>, req: object) => { map.set(req, phone); return true; },
  }));
  vi.doMock("../device-pairing/handle", () => ({ takePairingHandle: () => "handle" }));
  vi.doMock("../../middleware/rateLimit", () => ({ rateLimit: () => pass }));
  vi.doMock("../../middleware/auth", () => ({ authMiddleware: (req: { auth?: unknown }, _res: unknown, next: () => void) => {
    req.auth = { tenantId: "t", userId: "u" };
    runWithTenant("t", next);
  } }));
  vi.doMock("../jobs/router", () => ({ startJob: async () => null }));
  const { telegramRouter } = await import("./router");
  const server = express().use(express.json(), telegramRouter({ botId: ids.botId, secret: "", route: async () => "t" })).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/decide`;
    const decide = async (shows?: string) => {
      const f = await fixture("APPROVED", { op: "execute", review: { kind: "computer.command.v1" } }, "run.executor.effect.v1");
      source = f.source;
      const answer = await fetch(url, {
        method: "POST", headers: { "content-type": "application/json", ...(shows ? { "X-Braavo-Shows": shows } : {}) },
        body: JSON.stringify({ updateId: "one", ...await f.sign("APPROVED") }),
      });
      return [answer.status, f.tx.committed];
    };
    expect(await decide()).toEqual([404, false]);
    expect(await decide("computer.input.v1")).toEqual([404, false]);
    expect(await decide("computer.input.v1, computer.command.v1")).toEqual([200, true]);
  } finally {
    server.close();
  }
});

it("rejects signed decisions beyond the phone review byte limit", async () => {
  const f = await fixture("APPROVED", "界".repeat(5500));
  expect(await f.run(await f.sign("APPROVED"))).toBeNull();
  expect(f.tx.committed).toBe(false);
});

const later = new Date(now + 40000);
it.each([
  ["revoked", { revokedAt: new Date(now) }], ["relinked", { bindingId: "new" }], ["sender", { senderId: "7" }],
  ["chat", { chatId: "7" }], ["bot", { botId: "7" }], ["reverified", { verifiedAt: new Date(3) }],
  ["extended", { expiresAt: later }], ["user", { phone: { ...phone, userId: "other" } }],
  ["session", { phone: { ...phone, sessionId: "other" } }], ["tenant", { phone: { ...phone, tenantId: "other" } }],
  ["extra", { username: "u" }], ["nested", { phone: { ...phone, deviceId: "d" } }],
] as const)("rolls back a signed decision when the channel owner is no longer current: %s", async (_, patch) => {
  for (const decision of ["APPROVED", "REJECTED"] as const) {
    const f = await fixture(decision);
    f.state.current = { ...structuredClone(f.owner), ...patch };
    expect(await f.run(await f.sign(decision))).toBeNull();
    expect(f.tx.committed).toBe(false);
  }
});
it.each(["missing", "throws", "status"])("fails closed when the current owner lookup is %s", async scenario => {
  const f = await fixture(scenario === "status" ? "STATUS" : "APPROVED");
  if (scenario === "missing" || scenario === "status") f.state.current = null;
  if (scenario === "throws") f.source.current = async () => { throw new Error("offline"); };
  expect(await f.run(scenario === "status" ? undefined : await f.sign("APPROVED"))).toBeNull();
  expect(f.tx.committed).toBe(false);
});
it("rechecks the current owner inside the decision transaction after the signed write", async () => {
  const f = await fixture("APPROVED");
  const seen: boolean[] = [];
  f.source.current = async (tx, bindingId) => {
    seen.push((tx as unknown as typeof f.tx).committed);
    return { ...structuredClone(f.owner), bindingId };
  };
  expect(await f.run(await f.sign("APPROVED"))).toMatchObject({ status: "APPROVED" });
  expect(seen).toEqual([true]);
});
it("rechecks the current owner on the status path", async () => {
  const f = await fixture();
  let calls = 0;
  const current = f.source.current;
  f.source.current = async (tx, bindingId) => { calls++; return current(tx, bindingId); };
  expect(await f.run()).toMatchObject({ status: "PENDING" });
  expect(calls).toBe(1);
});
it("rolls back when the grant expires while the owner is rechecked", async () => {
  const f = await fixture("APPROVED");
  const current = f.source.current;
  f.source.current = async (tx, bindingId) => { f.tx.time += 90000; return current(tx, bindingId); };
  expect(await f.run(await f.sign("APPROVED"))).toBeNull();
  expect(f.tx.committed).toBe(false);
});

it("a phone session that did not make the link may sign, one the approval is not bound to may not", async () => {
  const f = await fixture("APPROVED");
  f.owner.phone.sessionId = "earlier";
  expect(await f.run(await f.sign("APPROVED"))).toMatchObject({ status: "APPROVED" });
  const g = await fixture("APPROVED");
  expect(await g.run(await g.sign("APPROVED"), { ...phone, sessionId: "later" })).toBeNull();
  expect(g.outcomes).toEqual(["refused"]);
  const h = await fixture("APPROVED");
  expect(await h.run(await h.sign("APPROVED"), { ...phone, userId: "other" })).toBeNull();
  expect(h.outcomes).toEqual([]);
});
it("gives a decision longer than a status question", async () => {
  const age = async (operation: "STATUS" | "APPROVED", ms: number) => {
    const f = await fixture(operation);
    Object.assign(f.event, { issuedAt: new Date(now - ms) });
    const answer = await f.run(operation === "STATUS" ? undefined : await f.sign("APPROVED"));
    return [answer?.status ?? null, f.outcomes];
  };
  expect(await age("STATUS", 60_000)).toEqual([null, ["status_none"]]);
  expect(await age("APPROVED", 90_000)).toEqual(["APPROVED", ["approved"]]);
});
it("keeps no outcome when the decision is rolled back", async () => {
  const f = await fixture("APPROVED");
  f.state.current = null;
  expect(await f.run(await f.sign("APPROVED"))).toBeNull();
  expect(f.outcomes).toEqual([]);
});
it("works outside the test runtime, where its switch decides", async () => {
  vi.stubEnv("NODE_ENV", "production");
  expect(await (await fixture()).run()).toMatchObject({ status: "PENDING" });
});
