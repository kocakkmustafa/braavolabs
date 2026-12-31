/** ONY-13: a decision without a proof names the kind of client and the sign-in, over real HTTP and Postgres. */
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, signedWith, type Seed } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;
if (redisUrl) process.env.REDIS_URL = redisUrl;
process.env.AUTH_COOKIE_MODE = "true";

vi.mock("../../modules/pipeline/runner", () => ({
  enqueueRun: vi.fn().mockResolvedValue(undefined),
  registerSchedule: vi.fn().mockResolvedValue(undefined),
  removeSchedule: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const nothing = { decidedFrom: null, decidedSession: null, decidedChannel: null, decidedClientId: null };

describe.skipIf(!hasTestDb || !redisUrl)("ONY-13 the session of an ordinary decision", () => {
  let db: PrismaClient;
  let seed: Seed;
  let base: string;
  let stop: () => void;
  const [me, peer] = [randomUUID(), randomUUID()];
  const logins = { phone: randomUUID(), browser: randomUUID(), quiet: randomUUID() };

  type Sender = { user?: string; login?: string; cookie?: boolean; both?: string; body?: Record<string, unknown> };
  const send = (path: string, body: unknown, { user = me, login, cookie, both }: Sender = {}) => {
    const token = (id?: string) => jwt.sign({ userId: user, tenantId: seed.tenantId, role: "ADMIN", ...(id ? { pushSessionId: id } : {}) }, process.env.JWT_SECRET!);
    return fetch(`${base}/approvals${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", "User-Agent": "Braavolabs-iPhone", "X-Platform": "ios",
        ...(cookie || both ? { Cookie: `bv_access_token=${token(both ?? login)}` } : {}),
        ...(cookie ? {} : { Authorization: `Bearer ${token(login)}` }) },
      body: JSON.stringify(body),
    });
  };
  const pending = async (more: Record<string, unknown> = {}) => (await db.approval.create({ data: {
    runId: await seedRun(db, seed, "WAITING_APPROVAL"), tenantId: seed.tenantId, type: "INPUT", description: "Synthetic", status: "PENDING", ...more } })).id;
  const read = (id: string) => db.approval.findUniqueOrThrow({ where: { id },
    select: { decidedFrom: true, decidedSession: true, decidedChannel: true, decidedClientId: true } });
  const decided = async (sender: Sender, decision: "APPROVED" | "REJECTED" = "APPROVED") => {
    const id = await pending();
    const response = await send(`/${id}/decide`, { decision, ...sender.body }, sender);
    expect(response.status, await response.clone().text()).toBe(200);
    return { id, body: await response.text() };
  };

  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "ony13");
    const { tenantId, companyId } = seed;
    await db.user.createMany({ data: [me, peer].map(id => ({ id, tenantId, email: `${id}@example.invalid`, role: "ADMIN" as const, emailVerifiedAt: new Date() })) });
    await db.companyMember.createMany({ data: [me, peer].map(userId => ({ tenantId, companyId, userId })) });
    const { createPushSession, registerPushDevice } = await import("../../lib/pushOwnership");
    const { runWithTenant } = await import("../../lib/tenant-context");
    await runWithTenant(tenantId, async () => {
      for (const login of Object.values(logins)) await createPushSession({ tenantId, userId: me }, login, new Date(Date.now() + 3_600_000));
      await registerPushDevice({ tenantId, userId: me, pushSessionId: logins.phone }, { token: "synthetic-" + logins.phone, revision: 1, platform: "ios", locale: "en" });
    });
    const { approvalRouter } = await import("../../modules/approval/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use("/approvals", express.json(), approvalRouter, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stop = () => { server.closeAllConnections(); server.close(); };
  });
  afterEach(() => { delete process.env.APPROVAL_SESSION_STAMP; });
  afterAll(async () => {
    stop?.();
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  it("stores nothing and offers no file while the switch is off", async () => {
    const { id } = await decided({ login: logins.phone });
    expect(await read(id)).toEqual(nothing);
    const input = { approvalId: id, challenge: "a".repeat(64) };
    expect((await send("/paired/audit-export", input)).status).toBe(404);
    expect((await send("/paired/audit-export/verify", { ...input, sha256: "b".repeat(64) })).status).toBe(404);
  });

  it("names the phone and the web app from the sign-in, and nothing that the client says", async () => {
    process.env.APPROVAL_SESSION_STAMP = "true";
    const phone = await decided({ login: logins.phone });
    const again = await decided({ login: logins.phone }, "REJECTED");
    const web = await decided({ login: logins.browser, cookie: true });
    const stamp = await read(phone.id);
    expect(stamp).toEqual({ ...nothing, decidedFrom: "phone", decidedSession: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await read(again.id)).toEqual(stamp);
    const other = await read(web.id);
    expect(other).toEqual({ ...nothing, decidedFrom: "web", decidedSession: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(other.decidedSession).not.toBe(stamp.decidedSession);
    // Neither the id of the sign-in nor a plain hash of it is stored, and no answer shows the stamp.
    for (const login of Object.values(logins)) expect(JSON.stringify([stamp, other])).not.toMatch(new RegExp(`${login}|${sha(login)}`));
    expect(phone.body + web.body).not.toContain("decidedSession");

    // A phone without notifications, although its headers and its body claim a device: not known, and not guessed.
    const claims = { decidedFrom: "phone", decidedSession: "c".repeat(64), channel: "phone", device: "iPhone" };
    expect(await read((await decided({ login: logins.quiet, body: claims })).id)).toMatchObject({ decidedFrom: null, decidedChannel: null, decidedClientId: null });
    expect((await read((await decided({ login: logins.quiet, body: claims })).id)).decidedSession).not.toBe(claims.decidedSession);
    // A token beside a cookie: the token let the request in, so the cookie says nothing.
    expect(await read((await decided({ login: logins.quiet, both: logins.browser })).id)).toMatchObject({ decidedFrom: null });
    // The phone of another person gives this one nothing; a token without a sign-in id has no session to name.
    expect(await read((await decided({ user: peer, login: logins.phone })).id)).toMatchObject({ decidedFrom: null });
    expect(await read((await decided({})).id)).toEqual(nothing);
  });

  it("keeps the unsigned stamp away from a signed decision and gives no right", async () => {
    process.env.APPROVAL_SESSION_STAMP = "true";
    const { id } = await decided({ login: logins.phone });
    const { buildApprovalStamp } = await import("../../modules/approval/exact-action");
    const { claimPermission, observePermissionRole, permissionAction, currentPolicyRevision } = await import("../../modules/approval/scoped-policy");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const { tenantTx } = await import("../../lib/db");
    const transact = <T>(fn: Parameters<typeof tenantTx<T>>[0]) => runWithTenant(seed.tenantId, () => tenantTx(fn));
    const actor = { tenantId: seed.tenantId, userId: me };
    const agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Reader", role: "reader", systemPrompt: "Read" } });
    const session = (await read(id)).decidedSession!;
    const tryWith = async (stamp: Record<string, unknown>) => {
      const runId = await seedRun(db, seed, "RUNNING");
      const target = { ...actor, companyId: seed.companyId, agentId, runId, planVersion: 1 };
      const scope = { ...target, authorizationRevision: await transact(tx => observePermissionRole(tx, target)),
        policyRevision: (await transact(tx => currentPolicyRevision(tx)))!, role: "ADMIN", toolName: "browser.read", origin: "https://example.org",
        mode: "auto", baseline: "inherit", restriction: "inherit", costMicros: 0, thresholdMicros: 1 };
      const selection = { duration: "task", surface: "phone", actionHash: "v1:" + "3".repeat(64), expiresAt: Date.now() + 60_000 };
      const row = await db.approval.create({ data: { ...buildApprovalStamp(permissionAction(scope, selection)), runId, type: "INPUT", status: "APPROVED",
        description: "Synthetic", decidedBy: me, decidedAt: new Date(), ...stamp } });
      return transact(tx => claimPermission(tx, scope, selection, row.id));
    };
    expect(await tryWith({ decidedFrom: "phone", decidedSession: session })).toBe(false);
    // The same card with a signed phone is allowed: the refusal above is the missing signature and nothing else.
    const signed = await signedWith(db, actor, "phone");
    expect(await tryWith(signed)).toBe(true);
    // The database keeps the two apart, whoever writes, and takes no other word.
    await expect(db.approval.update({ where: { id }, data: signed })).rejects.toThrow(/approvals_unsigned_stamp_check/);
    await expect(db.approval.update({ where: { id }, data: { decidedFrom: "desktop" } })).rejects.toThrow(/approvals_decided_from_check/);
    await expect(db.approval.update({ where: { id }, data: { decidedSession: logins.phone } })).rejects.toThrow(/approvals_decided_session_check/);
  });

  it("writes the file of an ordinary decision, says not signed, and only for the person who decided", async () => {
    process.env.APPROVAL_SESSION_STAMP = "true";
    const challenge = sha(randomUUID());
    const cells = async (id: string) => {
      const response = await send("/paired/audit-export", { approvalId: id, challenge });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("content-type")).toContain("text/csv");
      const csv = await response.text();
      const [head, row] = csv.split("\r\n").map(line => line.split(","));
      return { csv, row: Object.fromEntries(head!.map((name, i) => [name, row![i]])) };
    };
    const phone = await decided({ login: logins.phone });
    const web = await decided({ login: logins.browser, cookie: true }, "REJECTED");
    const none = await decided({});
    const first = await cells(phone.id);
    expect(first.row).toMatchObject({ format: "braavo_session_v1", channel: "phone", signed: "not_signed", device: "none",
      session: expect.stringMatching(/^ref_[0-9a-f]{32}$/), decision: "APPROVED" });
    expect((await cells(web.id)).row).toMatchObject({ channel: "web", signed: "not_signed", decision: "REJECTED" });
    expect((await cells(none.id)).row).toMatchObject({ channel: "unknown", signed: "not_signed", device: "none", session: "none" });
    for (const secret of [phone.id, me, seed.tenantId, logins.phone, (await read(phone.id)).decidedSession!]) expect(first.csv).not.toContain(secret);

    const signedId = await pending({ status: "APPROVED", decidedBy: me, decidedAt: new Date(), ...await signedWith(db, { tenantId: seed.tenantId, userId: me }, "cli") });
    expect((await cells(signedId)).row).toMatchObject({ channel: "cli", signed: "signed", session: "none", device: expect.stringMatching(/^ref_[0-9a-f]{32}$/) });

    const input = { approvalId: phone.id, challenge };
    const verify = async (body: object, sender?: Sender) => send("/paired/audit-export/verify", body, sender);
    expect(await (await verify({ ...input, sha256: sha(first.csv) })).json()).toEqual({ matches: true });
    expect(await (await verify({ ...input, sha256: sha(first.csv.replace("not_signed", "signed")) })).json()).toEqual({ matches: false });
    expect(await (await verify({ approvalId: web.id, challenge, sha256: sha(first.csv) })).json()).toEqual({ matches: false });
    // Another person of the same company, an open card, an unknown id, and the decider after leaving the company.
    expect((await send("/paired/audit-export", input, { user: peer })).status).toBe(404);
    expect((await send("/paired/audit-export", { ...input, approvalId: await pending() })).status).toBe(404);
    expect((await send("/paired/audit-export", { ...input, approvalId: randomUUID() })).status).toBe(404);
    await db.companyMember.deleteMany({ where: { tenantId: seed.tenantId, userId: me } });
    expect((await send("/paired/audit-export", input)).status).toBe(404);
  });
});
