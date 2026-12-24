/**
 * OTO-02 (BRA-508) — the single-use n8n control permit on a REAL Postgres.
 * Skips unless TEST_DATABASE_URL is set (see db-harness.ts). With
 * TEST_RUNTIME_DATABASE_URL the code under test runs as restricted aicos_app.
 *
 * Synthetic authority and a loopback n8n only. Proves: the decision window is
 * judged by the database clock (not this host's), one approved decision drives
 * at most one provider call for its own run, and an expired or replayed
 * decision makes no call and leaves the row unconsumed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { controlBinding } from "../../modules/external/webhook";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

vi.mock("../../modules/external/n8n-authority", () => ({
  currentN8nAuthority: async (scope: { tenantId: string }) => ({ userId: owners.get(scope.tenantId), revision: "synthetic" }),
  authorityIn: async (_tx: unknown, scope: { tenantId: string }) => ({ userId: owners.get(scope.tenantId), revision: "synthetic" }),
}));
const owners = new Map<string, string>();
// Real clock unless a test queues instants (only to land expiry inside the write).
const clocks: Date[] = [];
vi.mock("../../modules/approval/grant-clock", async importOriginal => {
  const real = await importOriginal<typeof import("../../modules/approval/grant-clock")>();
  return { ...real, grantClockIn: async (tx: never) => clocks.shift() ?? real.grantClockIn(tx) };
});

bindEnvToTestDb();
const d = hasTestDb ? describe : describe.skip;

d("n8n permit timeout and single use (real Postgres)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let connId: string;
  let server: http.Server;
  const calls: string[] = [];
  let mod: typeof import("../../modules/external/n8n-approval");
  let control: typeof import("../../modules/external/control");
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;

  const insecure = process.env.EXTERNAL_ALLOW_INSECURE_HTTP;
  beforeAll(async () => {
    process.env.EXTERNAL_ALLOW_INSECURE_HTTP = "true";
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "oto02");
    userId = randomUUID();
    owners.set(seed.tenantId, userId);
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "OWNER" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId, role: "OWNER" } });
    const app = express();
    app.post("/api/v1/workflows/:id/:verb", (req, res) => { calls.push(req.path); res.json({ id: req.params.id }); });
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const { encrypt } = await import("../../lib/encryption");
    const { credentialsAad } = await import("../../modules/external/poller");
    connId = randomUUID();
    await db.externalConnection.create({ data: { id: connId, tenantId: seed.tenantId, companyId: seed.companyId,
      platform: "N8N", label: "synthetic", baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
      encryptedCredentials: encrypt("synthetic-key", credentialsAad(seed.tenantId, connId)) } });
    mod = await import("../../modules/external/n8n-approval");
    control = await import("../../modules/external/control");
    ({ runWithTenant } = await import("../../lib/tenant-context"));
  });
  afterAll(async () => {
    server?.close();
    if (insecure === undefined) delete process.env.EXTERNAL_ALLOW_INSECURE_HTTP;
    else process.env.EXTERNAL_ALLOW_INSECURE_HTTP = insecure;
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  async function dbNow() {
    const [row] = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
    return row.now;
  }

  // An APPROVED, unconsumed EXTERNAL_CONTROL row on a RUNNING run, pinned to n8n.
  async function approved(expiresInMs: number) {
    const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    const id = randomUUID();
    const conn = await db.externalConnection.findUniqueOrThrow({ where: { id: connId } });
    const scope = { approvalId: id, tenantId: seed.tenantId, companyId: seed.companyId, runId, runStepId: "step-1",
      connectionId: connId, action: "PAUSE", targetId: "wf-" + id.slice(0, 8) };
    const n8n = await runWithTenant(seed.tenantId, () => mod.pinN8n(conn, scope));
    expect(n8n).not.toBeNull();
    const metadata = { toolName: "external_control", n8n, connectionId: connId, action: "PAUSE", targetId: scope.targetId, binding: controlBinding(conn) };
    const now = await dbNow();
    await db.approval.create({ data: { id, runId, tenantId: seed.tenantId, type: "EXTERNAL_CONTROL", description: "pause",
      metadata: metadata as never, status: "APPROVED", decidedBy: userId, decidedAt: now,
      expiresAt: new Date(now.getTime() + expiresInMs) } });
    const row = { id, runId, metadata };
    return { row, conn, review: mod.reviewFor(row, userId)!, targetId: scope.targetId };
  }

  async function dispatch(a: Awaited<ReturnType<typeof approved>>) {
    return runWithTenant(seed.tenantId, async () => {
      const beforeSend = async () =>
        (await mod.spendControl(a.row, { tenantId: seed.tenantId, userId }, seed.companyId, a.conn, a.review)).permit;
      return control.runControlAction({ beforeSend, conn: a.conn, actor: userId, type: "PAUSE", targetId: a.targetId });
    });
  }

  it("a live decision reaches n8n exactly once and cannot be replayed", async () => {
    const a = await approved(60_000);
    calls.length = 0;
    const results = await Promise.allSettled([dispatch(a), dispatch(a)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(calls).toEqual([`/api/v1/workflows/${a.targetId}/deactivate`]);
    expect((await db.approval.findUniqueOrThrow({ where: { id: a.row.id } })).consumedAt).not.toBeNull();
    await expect(dispatch(a)).rejects.toThrow("Control no longer available");
    expect(calls).toHaveLength(1);
  });

  it("refuses an expired decision by the database clock even when this host's clock is earlier", async () => {
    const a = await approved(-1_000);
    calls.length = 0;
    vi.useFakeTimers({ toFake: ["Date"], now: (await dbNow()).getTime() - 10 * 60_000 });
    try {
      await expect(dispatch(a)).rejects.toThrow("Control no longer available");
    } finally {
      vi.useRealTimers();
    }
    expect(calls).toHaveLength(0);
    expect((await db.approval.findUniqueOrThrow({ where: { id: a.row.id } })).consumedAt).toBeNull();
  });

  it("rolls back the consuming write in PostgreSQL when expiry passes inside it", async () => {
    const a = await approved(60_000);
    calls.length = 0;
    const { expiresAt } = await db.approval.findUniqueOrThrow({ where: { id: a.row.id } });
    clocks.push(new Date(expiresAt!.getTime() - 1), new Date(expiresAt!.getTime()));
    await expect(dispatch(a)).rejects.toThrow("Approval expired");
    expect(clocks).toHaveLength(0);
    expect(calls).toHaveLength(0);
    expect((await db.approval.findUniqueOrThrow({ where: { id: a.row.id } })).consumedAt).toBeNull();
    // The same decision is still claimable once, so the refusal burned nothing.
    await dispatch(a);
    expect(calls).toHaveLength(1);
  });

  it("opens the n8n window on the database clock even when this host's clock is behind", async () => {
    const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    const { executeTool } = await import("../../modules/agent/tool-executor");
    const before = await dbNow();
    vi.useFakeTimers({ toFake: ["Date"], now: before.getTime() - 10 * 60_000 });
    let r: Awaited<ReturnType<typeof executeTool>>;
    try {
      r = await runWithTenant(seed.tenantId, () => executeTool("external_control",
        { connectionId: connId, action: "PAUSE", targetId: "wf-open" },
        { tenantId: seed.tenantId, companyId: seed.companyId, runId, runStepId: "step-open" } as never));
    } finally {
      vi.useRealTimers();
    }
    expect(r.status).toBe("PENDING_APPROVAL");
    const after = await dbNow();
    const row = await db.approval.findFirstOrThrow({ where: { runId, tenantId: seed.tenantId, type: "EXTERNAL_CONTROL" } });
    expect(row.expiresAt!.getTime()).toBeGreaterThanOrEqual(before.getTime() + 5 * 60_000);
    expect(row.expiresAt!.getTime()).toBeLessThanOrEqual(after.getTime() + 5 * 60_000);
  });

  it("a direct n8n control without a permit is refused before any call", async () => {
    const a = await approved(60_000);
    calls.length = 0;
    await expect(runWithTenant(seed.tenantId, () =>
      control.runControlAction({ conn: a.conn, actor: userId, type: "PAUSE", targetId: a.targetId }))).rejects.toThrow("Fresh approval required");
    expect(calls).toHaveLength(0);
    expect((await db.approval.findUniqueOrThrow({ where: { id: a.row.id } })).consumedAt).toBeNull();
  });
});
