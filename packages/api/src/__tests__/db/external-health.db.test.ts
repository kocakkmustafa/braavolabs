import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();
const realFetch = globalThis.fetch;

// OTO-01: GET /external-connections/:id/health over real HTTP and real Postgres.
// With TEST_RUNTIME_DATABASE_URL the router runs as restricted aicos_app (RLS on).
// Synthetic rows only; fetch is stubbed to throw, so no provider is reached.
it.skipIf(!hasTestDb)("OTO-01: last real success, threshold and cost; a poll is never success", async () => {
  const key = randomUUID();
  vi.stubEnv("JWT_SECRET", key);
  vi.stubEnv("EXTERNAL_HEALTH_LATE_AFTER_SEC", "3600");
  const fetchSpy = vi.fn(async () => { throw new Error("No provider traffic"); });
  vi.stubGlobal("fetch", fetchSpy);
  const { externalRouter } = await import("../../modules/external/router");
  const { errorHandler } = await import("../../middleware/error");
  const db = makeClient();
  const app = express();
  app.use("/api/v1/external-connections", express.json(), externalRouter, errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/external-connections`;
    const seed = await seedTenant(db, "oto01");
    const other = await seedTenant(db, "oto01-other");
    tenants.push(seed.tenantId, other.tenantId);
    const userId = randomUUID();
    const outsider = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, role: "MEMBER", email: `${userId}@example.invalid` } });
    await db.user.create({ data: { id: outsider, tenantId: other.tenantId, role: "OWNER", email: `${outsider}@example.invalid` } });
    const hiddenCompany = await db.company.create({
      data: { id: randomUUID(), tenantId: seed.tenantId, name: "Hidden", slug: "hid-" + seed.tenantId.slice(0, 8), status: "ACTIVE" },
    });

    const now = Date.now();
    const at = (sec: number) => new Date(now - sec * 1000);
    // Fresh poll (10 s ago, ACTIVE), but the only finished success is 2 h old.
    const conn = await db.externalConnection.create({ data: {
      tenantId: seed.tenantId, platform: "MAKE", label: "make", baseUrl: "https://eu1.make.com/api/v2/scenarios/1/logs",
      encryptedCredentials: "synthetic", status: "ACTIVE", lastPolledAt: at(10), pollIntervalSec: 60,
    } });
    await db.externalRun.createMany({ data: [
      { connectionId: conn.id, externalId: "ok-old", status: "COMPLETED", startedAt: at(7300), finishedAt: at(7200), raw: { operations: 4 } },
      { connectionId: conn.id, externalId: "fail-new", status: "FAILED", startedAt: at(120), finishedAt: at(60), raw: { operations: 2 } },
      // Mirrored (row createdAt now) but still running: not a success.
      { connectionId: conn.id, externalId: "running", status: "RUNNING", startedAt: at(30), raw: {} },
      // COMPLETED without a provider finish time: only its start is a lower bound (older here).
      { connectionId: conn.id, externalId: "no-finish", status: "COMPLETED", startedAt: at(9000), finishedAt: null, raw: { operations: 1 } },
      // Provider clock far ahead: not evidence.
      { connectionId: conn.id, externalId: "future", status: "COMPLETED", startedAt: at(5), finishedAt: new Date(now + 3600_000), raw: {} },
      // Finish time later than our last write of the row: we cannot have seen it, not evidence.
      { connectionId: conn.id, externalId: "unseen", status: "COMPLETED", startedAt: at(4000), finishedAt: at(60), updatedAt: at(3000), raw: {} },
    ] });
    // Make reports success without a finish time: the start time is shown as a lower bound.
    const started = await db.externalConnection.create({ data: {
      tenantId: seed.tenantId, platform: "MAKE", label: "make2", baseUrl: "https://eu1.make.com/api/v2/scenarios/3/logs",
      encryptedCredentials: "synthetic", status: "ACTIVE", lastPolledAt: at(1),
    } });
    await db.externalRun.createMany({ data: [
      { connectionId: started.id, externalId: "s1", status: "COMPLETED", startedAt: at(100), raw: { operations: 5 } },
      { connectionId: started.id, externalId: "s0", status: "COMPLETED", startedAt: at(500), finishedAt: at(400), raw: { operations: 5 } },
    ] });
    // Generic endpoint with a money cost on two of three runs.
    const generic = await db.externalConnection.create({ data: {
      tenantId: seed.tenantId, platform: "GENERIC", label: "g", baseUrl: "https://feed.example.com/runs",
      encryptedCredentials: "synthetic", status: "ACTIVE", lastPolledAt: at(1),
    } });
    await db.externalRun.createMany({ data: [
      { connectionId: generic.id, externalId: "g1", status: "COMPLETED", startedAt: at(300), finishedAt: at(290), raw: { status: "ok", cost: 0.5, currency: "USD" } },
      { connectionId: generic.id, externalId: "g2", status: "FAILED", startedAt: at(200), finishedAt: at(190), raw: { status: "error", cost: 0.25, currency: "USD" } },
      { connectionId: generic.id, externalId: "g3", status: "COMPLETED", startedAt: at(100), finishedAt: at(90), raw: { status: "ok" } },
    ] });
    // A recent success in another tenant must not leak in.
    const foreign = await db.externalConnection.create({ data: {
      tenantId: other.tenantId, platform: "MAKE", label: "x", baseUrl: "https://eu1.make.com/api/v2/scenarios/2/logs",
      encryptedCredentials: "synthetic",
    } });
    await db.externalRun.create({ data: { connectionId: foreign.id, externalId: "ok-old", status: "COMPLETED", finishedAt: at(5), raw: { operations: 99 } } });
    const hidden = await db.externalConnection.create({ data: {
      tenantId: seed.tenantId, companyId: hiddenCompany.id, platform: "N8N", label: "h", baseUrl: "https://n8n.example.com",
      encryptedCredentials: "synthetic",
    } });
    const neverOk = await db.externalConnection.create({ data: {
      tenantId: seed.tenantId, platform: "N8N", label: "n", baseUrl: "https://n8n.example.com",
      encryptedCredentials: "synthetic", status: "ACTIVE", lastPolledAt: at(1),
    } });
    await db.externalRun.create({ data: { connectionId: neverOk.id, externalId: "1", status: "FAILED", finishedAt: at(100), raw: { status: "error" } } });

    const auth = (uid: string, tenantId: string) => ({ Authorization: `Bearer ${jwt.sign({ userId: uid, tenantId, role: "MEMBER" }, key)}` });
    const get = (id: string, uid = userId, tenantId = seed.tenantId) =>
      realFetch(`${base}/${id}/health`, { headers: auth(uid, tenantId) });

    // Flag OFF (unset, empty, anything but "true"): the route does not exist.
    delete process.env.EXTERNAL_AUTOMATION_HEALTH;
    expect((await get(conn.id)).status).toBe(404);
    for (const v of ["", "1", "TRUE"]) {
      vi.stubEnv("EXTERNAL_AUTOMATION_HEALTH", v);
      expect((await get(conn.id)).status).toBe(404);
    }
    vi.stubEnv("EXTERNAL_AUTOMATION_HEALTH", "true");

    const res = await get(conn.id);
    expect(res.status).toBe(200);
    const h = await res.json();
    expect(h.verdict).toBe("LATE");
    expect(h.lastSuccess).toMatchObject({ externalId: "ok-old", basis: "finished", cost: { kind: "operations", amount: 4 } });
    expect(Math.abs(Date.parse(h.lastSuccess.at) - at(7200).getTime())).toBeLessThan(1000);
    expect(h.threshold).toEqual({ seconds: 3600, source: "env" });
    expect(h.lateBySec).toBeGreaterThanOrEqual(3599);
    expect(h.query.status).toBe("ACTIVE");
    expect(Date.parse(h.query.lastQueriedAt)).toBeGreaterThan(Date.parse(h.lastSuccess.at));
    expect(Math.abs(Date.parse(h.lastFailureAt) - at(60).getTime())).toBeLessThan(1000);
    // Window: all 6 runs (the future-finish run started 5 s ago); 3 report operations.
    expect(h.cost).toMatchObject({
      scope: "MIRRORED_RUNS", operations: 7, reportedRuns: 3, unknownRuns: 3, allMirroredRunsReported: false, truncated: false,
    });

    const s = await (await get(started.id)).json();
    expect(s.verdict).toBe("OK");
    expect(s.lastSuccess).toMatchObject({ externalId: "s1", basis: "started" });
    expect(Math.abs(Date.parse(s.lastSuccess.at) - at(100).getTime())).toBeLessThan(1000);
    expect(s.cost).toMatchObject({ operations: 10, allMirroredRunsReported: true });

    const g = await (await get(generic.id)).json();
    expect(g.lastSuccess).toMatchObject({ externalId: "g3", basis: "finished", cost: null });
    expect(g.cost).toMatchObject({ money: [{ currency: "USD", amount: 0.75 }], reportedRuns: 2, unknownRuns: 1, operations: null });

    const n = await (await get(neverOk.id)).json();
    expect(n.verdict).toBe("NO_SUCCESS");
    expect(n.lastSuccess).toBeNull();
    expect(n.cost.unavailableReason).toBe("PROVIDER_REPORTS_NO_COST");

    // Other tenant's connection, a company the user is not a member of, and a cross-tenant caller: 404.
    expect((await get(foreign.id)).status).toBe(404);
    expect((await get(hidden.id)).status).toBe(404);
    expect((await get(conn.id, outsider, other.tenantId)).status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Read-only: the connection row was not touched.
    const after = await db.externalConnection.findUniqueOrThrow({ where: { id: conn.id } });
    expect(after.updatedAt.getTime()).toBe(conn.updatedAt.getTime());
  } finally {
    server.close();
    await dropTenants(db, tenants);
    await db.$disconnect();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

// OTO-01 b (schema batch 2 #809): the poller records when it first saw a run
// finished (server time, set once), health judges the provider finish time
// against that, and a connection's own delay threshold is settable by PATCH
// without moving config_version. Real Postgres; as aicos_app when configured.
it.skipIf(!hasTestDb)("OTO-01 b: first-observed finish time and per-connection threshold", async () => {
  vi.stubEnv("EXTERNAL_HEALTH_LATE_AFTER_SEC", "3600");
  vi.stubEnv("EXTERNAL_AUTOMATION_HEALTH", "true");
  const fetchSpy = vi.fn(async () => { throw new Error("No provider traffic"); });
  vi.stubGlobal("fetch", fetchSpy);
  const { externalRouter } = await import("../../modules/external/router");
  const { upsertExternalRun } = await import("../../modules/external/poller");
  const { runWithoutTenant } = await import("../../lib/tenant-context");
  const { errorHandler } = await import("../../middleware/error");
  // env.ts parses once per file: sign with the secret the auth middleware holds.
  const key = (await import("../../config/env")).env.JWT_SECRET;
  const db = makeClient();
  const app = express();
  app.use("/api/v1/external-connections", express.json(), externalRouter, errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/external-connections`;
    const seed = await seedTenant(db, "oto01b");
    tenants.push(seed.tenantId);
    const owner = randomUUID();
    await db.user.create({ data: { id: owner, tenantId: seed.tenantId, role: "OWNER", email: `${owner}@example.invalid` } });
    const headers = {
      Authorization: `Bearer ${jwt.sign({ userId: owner, tenantId: seed.tenantId, role: "OWNER" }, key)}`,
      "Content-Type": "application/json",
    };
    const now = Date.now();
    const at = (sec: number) => new Date(now - sec * 1000);
    const conn = await db.externalConnection.create({ data: {
      tenantId: seed.tenantId, platform: "N8N", label: "n8n", baseUrl: "https://n8n.example.com",
      encryptedCredentials: "synthetic", status: "ACTIVE", lastPolledAt: at(10), pollIntervalSec: 60,
    } });
    const poll = (ex: { externalId: string; status: string; startedAt?: string; finishedAt?: string }, when: Date) =>
      runWithoutTenant("test:oto01b", () => upsertExternalRun(conn.id, { workflowName: "wf", raw: {}, ...ex } as never, when));
    const row = (externalId: string) =>
      db.externalRun.findUniqueOrThrow({ where: { connectionId_externalId: { connectionId: conn.id, externalId } } });

    // Seen finished on first sight: observed = that poll's server time.
    await poll({ externalId: "real", status: "COMPLETED", startedAt: at(7300).toISOString(), finishedAt: at(7200).toISOString() }, at(7190));
    expect((await row("real")).finishedObservedAt?.getTime()).toBe(at(7190).getTime());
    // Re-read later: never moved.
    await poll({ externalId: "real", status: "COMPLETED", startedAt: at(7300).toISOString(), finishedAt: at(7200).toISOString() }, at(5));
    expect((await row("real")).finishedObservedAt?.getTime()).toBe(at(7190).getTime());
    // First seen running (no finish): null; the poll that first sees it finished sets it, once.
    await poll({ externalId: "late", status: "RUNNING", startedAt: at(4000).toISOString() }, at(3990));
    expect((await row("late")).finishedObservedAt).toBeNull();
    await poll({ externalId: "late", status: "COMPLETED", startedAt: at(4000).toISOString(), finishedAt: at(3900).toISOString() }, at(3800));
    await poll({ externalId: "late", status: "COMPLETED", startedAt: at(4000).toISOString(), finishedAt: at(3900).toISOString() }, at(60));
    expect((await row("late")).finishedObservedAt?.getTime()).toBe(at(3800).getTime());
    // A waiting run with a stop time (not final): no observation. When it really
    // finishes later, that poll stamps it; a re-read with the same finish keeps it.
    await poll({ externalId: "waiting", status: "RUNNING", startedAt: at(6100).toISOString(), finishedAt: at(6000).toISOString() }, at(5990));
    expect((await row("waiting")).finishedObservedAt).toBeNull();
    await poll({ externalId: "waiting", status: "COMPLETED", startedAt: at(6100).toISOString(), finishedAt: at(4500).toISOString() }, at(4400));
    await poll({ externalId: "waiting", status: "COMPLETED", startedAt: at(6100).toISOString(), finishedAt: at(4500).toISOString() }, at(30));
    expect((await row("waiting")).finishedObservedAt?.getTime()).toBe(at(4400).getTime());
    // An unparseable provider time is stored as no time and stamps nothing.
    await poll({ externalId: "garbled", status: "COMPLETED", startedAt: "not a date", finishedAt: "not a date" }, at(20));
    expect(await row("garbled")).toMatchObject({ startedAt: null, finishedAt: null, finishedObservedAt: null });
    // Provider clock ahead: first seen 3 h ago, yet reports a finish 50 min ago. Re-read
    // just now (updatedAt fresh), so only the first-observed time can refuse it.
    await poll({ externalId: "ahead", status: "COMPLETED", startedAt: at(10800).toISOString(), finishedAt: at(3000).toISOString() }, at(10700));
    await poll({ externalId: "ahead", status: "COMPLETED", startedAt: at(10800).toISOString(), finishedAt: at(3000).toISOString() }, at(1));
    const ahead = await row("ahead");
    expect(ahead.updatedAt.getTime()).toBeGreaterThan(at(60).getTime());
    expect(ahead.finishedObservedAt?.getTime()).toBe(at(10700).getTime());

    const get = async () => (await realFetch(`${base}/${conn.id}/health`, { headers })).json();
    let h = await get();
    // "ahead" (finish 3000 s ago) is the newest finish but not evidence; "late" (3900 s) is.
    expect(h.lastSuccess).toMatchObject({ externalId: "late", basis: "finished" });
    expect(h.verdict).toBe("LATE");
    expect(h.threshold).toEqual({ seconds: 3600, source: "env" });

    // Own threshold via PATCH: 8 days for a weekly automation. config_version unchanged.
    const before = await db.externalConnection.findUniqueOrThrow({ where: { id: conn.id } });
    const patch = (body: unknown) => realFetch(`${base}/${conn.id}`, { method: "PATCH", headers, body: JSON.stringify(body) });
    const p = await patch({ lateAfterSec: 8 * 24 * 3600 });
    expect(p.status).toBe(200);
    expect((await p.json()).lateAfterSec).toBe(8 * 24 * 3600);
    const afterPatch = await db.externalConnection.findUniqueOrThrow({ where: { id: conn.id } });
    expect(afterPatch.lateAfterSec).toBe(8 * 24 * 3600);
    expect(afterPatch.configVersion).toBe(before.configVersion);
    h = await get();
    expect(h.verdict).toBe("OK");
    expect(h.threshold).toEqual({ seconds: 8 * 24 * 3600, source: "connection" });
    // Outside 5 min to 30 days, or not an integer: refused, value kept.
    for (const bad of [299, 2592001, 600.5, "600"]) expect((await patch({ lateAfterSec: bad })).status).toBe(400);
    expect((await db.externalConnection.findUniqueOrThrow({ where: { id: conn.id } })).lateAfterSec).toBe(8 * 24 * 3600);
    // The change is audited with old and new value; refused values and other fields write no row.
    const audit = () => db.activityLog.findMany({ where: { resourceId: conn.id, action: "external.health_threshold.update" }, orderBy: { createdAt: "asc" } });
    expect((await audit()).map((a) => a.details)).toEqual([{ from: null, to: 8 * 24 * 3600 }]);
    expect((await patch({ label: "renamed" })).status).toBe(200);
    expect(await audit()).toHaveLength(1);
    // null returns to the server default.
    expect((await patch({ lateAfterSec: null })).status).toBe(200);
    expect((await patch({ lateAfterSec: null })).status).toBe(200); // unchanged value: no row
    expect((await audit()).map((a) => a.details)).toEqual([{ from: null, to: 8 * 24 * 3600 }, { from: 8 * 24 * 3600, to: null }]);
    h = await get();
    expect(h.threshold).toEqual({ seconds: 3600, source: "env" });
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    server.close();
    await dropTenants(db, tenants);
    await db.$disconnect();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

// OTO-01 c follow-up (SMALL-2 B): two PATCHes of the threshold at the same moment
// must not both claim the same old value in the audit row. The test row is held
// locked so that both requests have read the old value before either writes.
it.skipIf(!hasTestDb)("SMALL-2: two overlapping threshold edits audit a chain, not the same old value", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("No provider traffic"); }));
  const { externalRouter } = await import("../../modules/external/router");
  const { errorHandler } = await import("../../middleware/error");
  const key = (await import("../../config/env")).env.JWT_SECRET;
  const db = makeClient();
  const app = express();
  app.use("/api/v1/external-connections", express.json(), externalRouter, errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/external-connections`;
    const seed = await seedTenant(db, "small2");
    tenants.push(seed.tenantId);
    const owner = randomUUID();
    await db.user.create({ data: { id: owner, tenantId: seed.tenantId, role: "OWNER", email: `${owner}@example.invalid` } });
    const headers = {
      Authorization: `Bearer ${jwt.sign({ userId: owner, tenantId: seed.tenantId, role: "OWNER" }, key)}`,
      "Content-Type": "application/json",
    };
    const conn = await db.externalConnection.create({ data: {
      tenantId: seed.tenantId, platform: "N8N", label: "n8n", baseUrl: "https://n8n.example.com", encryptedCredentials: "synthetic", status: "ACTIVE",
    } });
    const patch = (lateAfterSec: number) =>
      realFetch(`${base}/${conn.id}`, { method: "PATCH", headers, body: JSON.stringify({ lateAfterSec }) });

    let both: Promise<Response[]> = Promise.resolve([]);
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM external_connections WHERE id = ${conn.id} FOR UPDATE`;
      both = Promise.all([patch(600), patch(1200)]);
      await new Promise((r) => setTimeout(r, 1500)); // both have read the old value and wait on the row lock
    }, { timeout: 20000 });
    expect((await both).map((r) => r.status)).toEqual([200, 200]);
    expect((await patch(1800)).status).toBe(200); // a later edit audits the end of the chain

    const audit = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: conn.id, action: "external.health_threshold.update" }, orderBy: { createdAt: "asc" } });
    const rows = audit.map((a) => a.details as { from: number | null; to: number });
    // Follow the chain from the default (null) by old value, not by timestamp (two rows may share a millisecond):
    // every old value must be the previous row's new value, each used once.
    expect(rows).toHaveLength(3);
    const chain: number[] = [];
    let at: number | null = null;
    for (let i = 0; i < rows.length; i++) {
      const next = rows.filter((r) => r.from === at);
      expect(next).toHaveLength(1);
      chain.push(next[0].to);
      at = next[0].to;
    }
    expect(chain.slice(-1)).toEqual([1800]);
    expect(new Set(chain)).toEqual(new Set([600, 1200, 1800]));
    expect((await db.externalConnection.findUniqueOrThrow({ where: { id: conn.id, tenantId: seed.tenantId } })).lateAfterSec).toBe(1800);
  } finally {
    server.close();
    await dropTenants(db, tenants);
    await db.$disconnect();
    vi.unstubAllGlobals();
  }
});
