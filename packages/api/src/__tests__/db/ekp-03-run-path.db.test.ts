/**
 * EKP-03 (BRA-453) — the member's own key over the mounted routes, bound to
 * the run record, and cut when the membership is removed. Synthetic keys only;
 * no provider is called (the handoff only records what it was given).
 * Runs as the restricted runtime role when TEST_RUNTIME_DATABASE_URL is set.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { expect, it, vi } from "vitest";
import { planHash } from "../../services/run-consent";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;

it.skipIf(!hasTestDb || !redisUrl)("EKP-03: own key from the session, run-record selection, removal cuts access", async () => {
  vi.stubEnv("JWT_SECRET", randomUUID());
  vi.stubEnv("REDIS_URL", redisUrl);
  vi.stubEnv("MEMBER_PROVIDER_KEYS", "false");
  const { companyRouter } = await import("../../modules/company/router");
  const { memberProviderKeysRouter } = await import("../../modules/settings/member-provider-keys-router");
  const { runRouter } = await import("../../modules/run/router");
  const { useRunOwnerProviderKey } = await import("../../services/member-provider-key");
  const { issueTokenPair } = await import("../../modules/auth/auth.service");
  const { runWithTenant } = await import("../../lib/tenant-context");
  const { errorHandler } = await import("../../middleware/error");
  const { redis } = await import("../../lib/redis");
  const db = makeClient();
  const app = express();
  app.use(express.json());
  app.use("/companies", companyRouter);
  app.use("/member-provider-keys", memberProviderKeysRouter);
  app.use("/runs", runRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const seed = await seedTenant(db, "ekp03");
    const { tenantId, companyId } = seed;
    tenants.push(tenantId);
    const foreign = await seedTenant(db, "ekp03-foreign");
    tenants.push(foreign.tenantId);
    const owner = randomUUID();
    const alice = randomUUID();
    const bob = randomUUID();
    const outsider = randomUUID();
    for (const id of [owner, alice, bob, outsider]) {
      await db.user.create({
        data: { id, tenantId, email: `${id}@example.invalid`, role: id === owner ? "OWNER" : "MEMBER", aiConsentAt: new Date() },
      });
      if (id !== outsider) {
        await db.companyMember.create({ data: { tenantId, userId: id, companyId, role: id === owner ? "OWNER" : "MEMBER" } });
      }
    }
    const login = async (userId: string) => (await issueTokenPair(
      { tenantId, userId, role: userId === owner ? "OWNER" : "MEMBER" }, { pushSessionId: null },
    )).token;
    const [ownerT, aliceT, bobT, outsiderT] = await Promise.all([owner, alice, bob, outsider].map(login));
    const call = async (token: string, method: string, path: string, body?: object) => {
      const r = await fetch(base + path, {
        method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await r.text();
      return { status: r.status, body: text ? JSON.parse(text) : null, text };
    };
    const keyPath = `/member-provider-keys/${companyId}`;
    const SYNTH = "sk-synthetic-ekp03-" + randomUUID();

    // Flag OFF: indistinguishable from an unmounted path, nothing written.
    expect((await call(aliceT, "PUT", keyPath + "/OPENAI", { apiKey: SYNTH })).status).toBe(404);
    expect((await call(aliceT, "GET", keyPath)).status).toBe(404);
    expect(await db.memberProviderKey.count({ where: { tenantId } })).toBe(0);

    vi.stubEnv("MEMBER_PROVIDER_KEYS", "true");
    // A body can never name a key owner or membership.
    expect((await call(aliceT, "PUT", keyPath + "/OPENAI", { apiKey: SYNTH, userId: bob })).status).toBe(400);
    expect((await call(aliceT, "PUT", keyPath + "/OPENAI", { apiKey: SYNTH, membershipId: "x" })).status).toBe(400);
    expect((await call(aliceT, "PUT", keyPath + "/NOT_A_PROVIDER", { apiKey: SYNTH })).status).toBe(404);
    // Registration derives the membership from the session.
    expect((await call(aliceT, "PUT", keyPath + "/OPENAI", { apiKey: SYNTH })).status).toBe(204);
    const aliceMember = await db.companyMember.findFirstOrThrow({ where: { tenantId, companyId, userId: alice } });
    const stored = await db.memberProviderKey.findMany({ where: { tenantId } });
    expect(stored.map(r => [r.membershipId, r.provider])).toEqual([[aliceMember.id, "OPENAI"]]);
    expect(stored[0].ciphertext.startsWith("v4:")).toBe(true);
    expect(stored[0].ciphertext).not.toContain(SYNTH);
    const log = await db.activityLog.findMany({ where: { tenantId, action: { startsWith: "member.provider_key." } } });
    expect(log.map(l => [l.actor, l.action, l.details])).toEqual([[alice, "member.provider_key.set", { provider: "OPENAI" }]]);
    expect(JSON.stringify(log)).not.toContain(SYNTH);

    // Each member sees only their own; no key material in any response; others and outsiders change nothing.
    const listed = await call(aliceT, "GET", keyPath);
    expect(listed).toMatchObject({ status: 200, body: { providers: ["OPENAI"] } });
    expect(listed.text).not.toContain(SYNTH);
    expect((await call(bobT, "GET", keyPath)).body).toEqual({ providers: [] });
    expect((await call(ownerT, "GET", keyPath)).body).toEqual({ providers: [] });
    expect((await call(bobT, "DELETE", keyPath + "/OPENAI")).status).toBe(204); // Bob's own (empty) slot only.
    expect((await call(outsiderT, "PUT", keyPath + "/OPENAI", { apiKey: "x" })).status).toBe(404);
    expect((await call(outsiderT, "GET", keyPath)).status).toBe(404);
    expect((await call(aliceT, "PUT", `/member-provider-keys/${foreign.companyId}/OPENAI`, { apiKey: "x" })).status).toBe(404);
    expect(await db.memberProviderKey.count({ where: { tenantId } })).toBe(1);

    // Run path: the run record names the owner; the caller only names run and provider.
    const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    const handed: string[] = [];
    const use = (provider: "OPENAI" | "GOOGLE" = "OPENAI", t = tenantId) => runWithTenant(t, () =>
      useRunOwnerProviderKey({ tenantId: t, runId, provider }, (p, key) => { handed.push(p + ":" + key); }));
    const { steps } = await db.pipeline.findFirstOrThrow({ where: { id: seed.pipelineId, company: { tenantId } } });
    const consent = { ownerConsentUserId: alice, ownerConsentPlanHash: planHash(steps) };
    const denied = (p: Promise<void>) => expect(p).rejects.toThrow(/^Member credential unavailable$/);
    await denied(use()); // no owner yet
    await db.run.update({ where: { tenantId, id: runId }, data: { ownerUserId: alice, ...consent } });
    await use();
    await denied(use("GOOGLE"));
    await denied(use("OPENAI", foreign.tenantId));
    await db.run.update({ where: { tenantId, id: runId }, data: { ownerUserId: bob } });
    await denied(use()); // Bob holds no key; Alice's is never a fallback.
    await db.run.update({ where: { tenantId, id: runId }, data: { ownerUserId: alice, ...consent } });
    await db.run.update({ where: { tenantId, id: runId }, data: { state: "PAUSED" } });
    await denied(use());
    await db.run.update({ where: { tenantId, id: runId }, data: { state: "RUNNING" } });
    expect(handed).toEqual(["OPENAI:" + SYNTH]);

    // Every other recheck of the locked selection refuses, and recovers when restored.
    const flips: [() => Promise<unknown>, () => Promise<unknown>][] = [
      [() => db.run.update({ where: { tenantId, id: runId }, data: { status: "PAUSED" } }),
        () => db.run.update({ where: { tenantId, id: runId }, data: { status: "RUNNING" } })],
      [() => db.company.update({ where: { id: companyId }, data: { status: "PAUSED" } }),
        () => db.company.update({ where: { id: companyId }, data: { status: "ACTIVE" } })],
      [() => db.pipeline.update({ where: { id: seed.pipelineId }, data: { enabled: false } }),
        () => db.pipeline.update({ where: { id: seed.pipelineId }, data: { enabled: true } })],
      [() => db.user.update({ where: { id: alice }, data: { aiConsentAt: null } }),
        () => db.user.update({ where: { id: alice }, data: { aiConsentAt: new Date() } })],
    ];
    for (const [off, on] of flips) {
      await off();
      await denied(use());
      await on();
    }
    // Flag off at the service boundary; tenant context must equal the named tenant; async handoff refused.
    vi.stubEnv("MEMBER_PROVIDER_KEYS", "false");
    await denied(use());
    vi.stubEnv("MEMBER_PROVIDER_KEYS", "true");
    await denied(runWithTenant(foreign.tenantId, () =>
      useRunOwnerProviderKey({ tenantId, runId, provider: "OPENAI" }, () => undefined)));
    await denied(runWithTenant(tenantId, () => useRunOwnerProviderKey({ tenantId, runId, provider: "OPENAI" },
      (() => Promise.resolve()) as unknown as () => undefined)));
    await use();
    expect(handed).toEqual(["OPENAI:" + SYNTH, "OPENAI:" + SYNTH]);
    handed.length = 0;

    // Ownership handed over by someone else never spends the new owner's key;
    // the owner's own later assignment does.
    await db.run.update({ where: { tenantId, id: runId }, data: { ownerUserId: bob } });
    expect((await call(bobT, "PATCH", `/runs/${runId}/owner`, { ownerUserId: alice })).status).toBe(200);
    await denied(use());
    expect((await call(ownerT, "PATCH", `/runs/${runId}/owner`, { ownerUserId: alice })).status).toBe(200);
    await denied(use());
    expect((await call(aliceT, "PATCH", `/runs/${runId}/owner`, { ownerUserId: alice })).status).toBe(200);
    await use();
    expect(handed).toEqual(["OPENAI:" + SYNTH]);

    // Membership removal through the real route cuts access at once.
    expect((await call(ownerT, "DELETE", `/companies/${companyId}/members/${alice}`)).status).toBe(200);
    expect(await db.memberProviderKey.count({ where: { tenantId } })).toBe(0);
    await denied(use());
    expect((await call(aliceT, "GET", keyPath)).status).toBe(404);
    expect((await call(aliceT, "PUT", keyPath + "/OPENAI", { apiKey: SYNTH })).status).toBe(404);
    // Re-adding the member does not revive the old key; a new one must be registered.
    await db.companyMember.create({ data: { tenantId, userId: alice, companyId } });
    await denied(use());
    expect((await call(aliceT, "GET", keyPath)).body).toEqual({ providers: [] });
    expect((await call(aliceT, "PUT", keyPath + "/OPENAI", { apiKey: SYNTH + "-new" })).status).toBe(204);
    await use();
    expect((await call(aliceT, "DELETE", keyPath + "/OPENAI")).status).toBe(204);
    await denied(use());
    expect(handed).toEqual(["OPENAI:" + SYNTH, "OPENAI:" + SYNTH + "-new"]);
    // Bob's revoke of an empty slot wrote no audit row; Alice's set, set and revoke did.
    const audit = await db.activityLog.findMany({
      where: { tenantId, action: { startsWith: "member.provider_key." } }, orderBy: { createdAt: "asc" }, select: { actor: true, action: true },
    });
    expect(audit).toEqual([
      { actor: alice, action: "member.provider_key.set" },
      { actor: alice, action: "member.provider_key.set" },
      { actor: alice, action: "member.provider_key.revoke" },
    ]);
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>(resolve => server.close(() => resolve()));
    redis.disconnect();
    await dropTenants(db, tenants);
    await db.$disconnect();
  }
});
