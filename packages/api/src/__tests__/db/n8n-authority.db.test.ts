import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();

// ENT-10: user, run, connection and settings version in one snapshot.
// Synthetic rows only, no provider traffic (nothing here dispatches).
describe.skipIf(!hasTestDb)("n8n run authority", () => {
  const db = makeClient();
  const tenants: string[] = [];
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("binds the run initiator, run, step, connection and its version together", async () => {
    const fetch = vi.fn(async () => { throw new Error("No provider traffic"); });
    vi.stubGlobal("fetch", fetch);
    const { currentN8nAuthority } = await import("../../modules/external/n8n-authority");
    const { pinN8n, matchesN8n } = await import("../../modules/external/n8n-approval");
    const { runWithTenant, runWithoutTenant } = await import("../../lib/tenant-context");

    const seed = await seedTenant(db, "n8n-auth");
    tenants.push(seed.tenantId);
    const other = await seedTenant(db, "n8n-other");
    tenants.push(other.tenantId);
    const { tenantId, companyId, pipelineId } = seed;
    const userId = randomUUID();
    const peer = randomUUID();
    for (const id of [userId, peer]) {
      await db.user.create({ data: { id, tenantId, role: "ADMIN", email: id + "@example.invalid" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId: id } });
    }
    const agent = await db.agent.create({ data: { companyId, name: "Agent", role: "ops", systemPrompt: "test", tools: [] } });
    const otherCompany = await db.company.create({
      data: { id: randomUUID(), tenantId, name: "Co-2", slug: "co2-" + tenantId.slice(0, 8), status: "ACTIVE" },
    });
    const foreignAgent = await db.agent.create({ data: { companyId: otherCompany.id, name: "X", role: "ops", systemPrompt: "t", tools: [] } });

    // A manual run whose initiator the database recorded at INSERT.
    const startRun = async (actor: string | null) => {
      const id = randomUUID();
      await db.$transaction(async tx => {
        if (actor) await tx.$queryRaw`SELECT set_config('app.mcp_initiator', ${actor}, true)`;
        await tx.run.create({ data: { id, pipelineId, tenantId, workspaceId: companyId, status: "PENDING", ownerUserId: actor ?? userId } });
      });
      await db.run.update({ where: { id }, data: { status: "RUNNING" } });
      const step = await db.runStep.create({ data: { runId: id, agentId: agent.id, stepIndex: 0, name: "s0", status: "RUNNING", reasoning: "test" } });
      return { runId: id, runStepId: step.id };
    };
    const { runId, runStepId } = await startRun(userId);
    const conn = await db.externalConnection.create({ data: {
      tenantId, companyId, platform: "N8N", label: "n8n", baseUrl: "http://127.0.0.1:9", encryptedCredentials: "synthetic",
    } });
    const scope = {
      tenantId, companyId, approvalId: randomUUID(), runId, runStepId, connectionId: conn.id, action: "PAUSE", targetId: "wf1",
    };
    const read = (s: Partial<typeof scope> = {}) => runWithTenant(s.tenantId ?? tenantId, () => currentN8nAuthority({ ...scope, ...s }));

    vi.stubEnv("N8N_RUN_AUTHORITY", "false");
    expect(await read()).toBeNull();
    vi.stubEnv("N8N_RUN_AUTHORITY", "true");

    const first = await read();
    expect(first?.userId).toBe(userId);
    expect(first?.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(await read()).toEqual(first);
    // The agent tool runs in the pipeline worker, outside any request tenant scope.
    expect(await runWithoutTenant("worker:pipeline-runs", () => currentN8nAuthority(scope))).toEqual(first);
    expect((await read({ action: "RESUME" }))?.userId).toBe(userId);

    // The run waits for this approval: same authority.
    await db.run.update({ where: { id: runId }, data: { status: "WAITING_APPROVAL" } });
    expect(await read()).toEqual(first);

    // Scope never widens: no retry, trigger or stop; no foreign tenant, company, step or connection.
    for (const action of ["TRIGGER", "STOP", "RETRY"]) expect(await read({ action })).toBeNull();
    expect(await read({ tenantId: other.tenantId })).toBeNull();
    expect(await read({ companyId: other.companyId })).toBeNull();
    expect(await read({ companyId: otherCompany.id })).toBeNull();
    expect(await read({ connectionId: randomUUID() })).toBeNull();
    expect(await read({ runStepId: "bad id" })).toBeNull();
    const second = await startRun(userId);
    expect(await read({ runStepId: second.runStepId })).toBeNull();
    const foreignStep = await db.runStep.create({ data: { runId, agentId: foreignAgent.id, stepIndex: 1, name: "s1", status: "RUNNING", reasoning: "t" } });
    expect(await read({ runStepId: foreignStep.id })).toBeNull();

    // A run without a recorded initiator (owner alone is reassignable) has no authority.
    const unmarked = await startRun(null);
    expect(await read(unmarked)).toBeNull();

    // Owner reassigned away from the initiator.
    await db.run.update({ where: { id: runId }, data: { ownerUserId: peer } });
    expect(await read()).toBeNull();
    await db.run.update({ where: { id: runId }, data: { ownerUserId: userId } });

    // User demoted: no authority while demoted (re-checked at every step).
    await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
    expect(await read()).toBeNull();
    await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
    const afterUser = await read();
    expect(afterUser).toEqual(first);
    // A password-reset style write to the user row does not burn the review.
    await db.user.update({ where: { id: userId }, data: { resetTokenHash: "synthetic", resetTokenExpiresAt: new Date() } });
    expect(await read()).toEqual(first);

    // Membership removed and re-added is a new membership.
    await db.companyMember.deleteMany({ where: { tenantId, companyId, userId } });
    expect(await read()).toBeNull();
    await db.companyMember.create({ data: { tenantId, companyId, userId } });
    const afterMember = await read();
    expect(afterMember?.revision).not.toBe(afterUser?.revision);

    // Company paused: no authority while paused.
    await db.company.update({ where: { id: companyId }, data: { status: "PAUSED" } });
    expect(await read()).toBeNull();
    await db.company.update({ where: { id: companyId }, data: { status: "ACTIVE" } });
    const afterCompany = await read();
    expect(afterCompany).toEqual(afterMember);

    // Connection disabled then re-enabled (ABA) or moved company: new version every time.
    await db.externalConnection.update({ where: { id: conn.id }, data: { enabled: false } });
    expect(await read()).toBeNull();
    await db.externalConnection.update({ where: { id: conn.id }, data: { enabled: true } });
    const afterEnable = await read();
    expect(afterEnable?.revision).not.toBe(afterCompany?.revision);
    // ENT-10 b: a poll's bookkeeping (and updated_at it moves) keeps the version.
    await db.externalConnection.update({ where: { id: conn.id }, data: {
      lastPolledAt: new Date(), status: "ERROR", cursor: "c1", lastError: "synthetic",
    } });
    const afterPoll = await read();
    expect(afterPoll).toEqual(afterEnable);
    // A label or poll-interval change is configuration: new version.
    await db.externalConnection.update({ where: { id: conn.id }, data: { label: "n8n-2" } });
    const afterLabel = await read();
    expect(afterLabel?.revision).not.toBe(afterPoll?.revision);
    await db.externalConnection.update({ where: { id: conn.id }, data: { pollIntervalSec: 120 } });
    expect((await read())?.revision).not.toBe(afterLabel?.revision);
    await db.externalConnection.update({ where: { id: conn.id }, data: { companyId: otherCompany.id } });
    expect(await read()).toBeNull();
    await db.externalConnection.update({ where: { id: conn.id }, data: { companyId: null } });
    const tenantWide = await read();
    expect(tenantWide?.userId).toBe(userId);
    expect(tenantWide?.revision).not.toBe(afterPoll?.revision);
    await db.externalConnection.update({ where: { id: conn.id }, data: { platform: "MAKE" } });
    expect(await read()).toBeNull();
    await db.externalConnection.update({ where: { id: conn.id }, data: { platform: "N8N", companyId } });

    // The review pin in n8n-approval is built on this authority and checked against it.
    const fresh = await db.externalConnection.findUniqueOrThrow({ where: { id: conn.id } });
    const pin = await runWithTenant(tenantId, () => pinN8n(fresh, scope));
    expect(pin?.userId).toBe(userId);
    const row = { id: scope.approvalId, runId, metadata: { connectionId: conn.id, action: "PAUSE", targetId: "wf1", n8n: pin } };
    const review = { approvalId: row.id, runId, userId, connectionId: conn.id, targetId: "wf1", action: "PAUSE" as const, revision: pin!.revision };
    const match = (actor: string, c = fresh) => runWithTenant(tenantId, () => matchesN8n(row, { userId: actor, tenantId }, companyId, c, review));
    expect(await match(userId)).toBe(true);
    expect(await match(peer)).toBe(false);
    // A poll keeps the pending review; a credential rotation burns it.
    await db.externalConnection.update({ where: { id: conn.id }, data: { cursor: "next", lastPolledAt: new Date(), status: "ACTIVE", lastError: null } });
    expect(await match(userId, await db.externalConnection.findUniqueOrThrow({ where: { id: conn.id } }))).toBe(true);
    await db.externalConnection.update({ where: { id: conn.id }, data: { encryptedCredentials: "rotated" } });
    expect(await match(userId, await db.externalConnection.findUniqueOrThrow({ where: { id: conn.id } }))).toBe(false);

    // TRIGGER never gets a pin; a paused or pending run has none either.
    expect(await runWithTenant(tenantId, () => pinN8n(fresh, { ...scope, action: "TRIGGER" }))).toBeNull();
    for (const status of ["PAUSED", "PENDING"] as const) {
      await db.run.update({ where: { id: runId }, data: { status } });
      expect(await read()).toBeNull();
    }
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    expect((await read())?.userId).toBe(userId);

    // An initiator who was never ADMIN/OWNER, or whose user row is erased, has none.
    const member = randomUUID();
    await db.user.create({ data: { id: member, tenantId, role: "MEMBER", email: member + "@example.invalid" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId: member } });
    expect(await read(await startRun(member))).toBeNull();
    const erased = randomUUID();
    await db.user.create({ data: { id: erased, tenantId, role: "ADMIN", email: erased + "@example.invalid" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId: erased } });
    const erasedRun = await startRun(erased);
    expect((await read(erasedRun))?.userId).toBe(erased);
    await db.user.delete({ where: { id: erased } });
    expect(await read(erasedRun)).toBeNull();

    // A finished run has no authority.
    await db.run.update({ where: { id: runId }, data: { status: "COMPLETED" } });
    expect(await read()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  }, 60_000);
});
