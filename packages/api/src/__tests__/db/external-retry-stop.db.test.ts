import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();

// OTO-03: RETRY and STOP of one mirrored n8n execution are authorized
// separately from each other and from PAUSE/RESUME, bound to the execution
// row of that connection and to the tenant policy epoch (ONY-06).
// Synthetic rows only, no provider traffic (nothing here dispatches).
describe.skipIf(!hasTestDb)("n8n execution retry and stop authority", () => {
  const db = makeClient();
  const tenants: string[] = [];
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("binds action, execution state and policy epoch; never widens PAUSE evidence", async () => {
    const fetch = vi.fn(async () => { throw new Error("No provider traffic"); });
    vi.stubGlobal("fetch", fetch);
    const { currentN8nAuthority } = await import("../../modules/external/n8n-authority");
    const { pinN8n, matchesN8n } = await import("../../modules/external/n8n-approval");
    const { runWithTenant } = await import("../../lib/tenant-context");

    const seed = await seedTenant(db, "oto03");
    tenants.push(seed.tenantId);
    const other = await seedTenant(db, "oto03-other");
    tenants.push(other.tenantId);
    const { tenantId, companyId, pipelineId } = seed;
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "ADMIN", email: userId + "@example.invalid" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId } });
    const agent = await db.agent.create({ data: { companyId, name: "Agent", role: "ops", systemPrompt: "test", tools: [] } });
    const runId = randomUUID();
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.mcp_initiator', ${userId}, true)`;
      await tx.run.create({ data: { id: runId, pipelineId, tenantId, workspaceId: companyId, status: "PENDING", ownerUserId: userId } });
    });
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    const step = await db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 0, name: "s0", status: "RUNNING", reasoning: "test" } });
    const conn = await db.externalConnection.create({ data: {
      tenantId, companyId, platform: "N8N", label: "n8n", baseUrl: "http://127.0.0.1:9", encryptedCredentials: "synthetic",
    } });
    const foreign = await db.externalConnection.create({ data: {
      tenantId: other.tenantId, companyId: other.companyId, platform: "N8N", label: "x", baseUrl: "http://127.0.0.1:9", encryptedCredentials: "synthetic",
    } });
    await db.externalRun.create({ data: { connectionId: conn.id, externalId: "41", status: "FAILED", workflowId: "wf" } });
    await db.externalRun.create({ data: { connectionId: conn.id, externalId: "42", status: "RUNNING" } });
    await db.externalRun.create({ data: { connectionId: foreign.id, externalId: "43", status: "FAILED", workflowId: "wf" } });
    // A second n8n connection in the SAME tenant: its executions are never this connection's.
    const sibling = await db.externalConnection.create({ data: {
      tenantId, companyId, platform: "N8N", label: "n8n-2", baseUrl: "http://127.0.0.1:9", encryptedCredentials: "synthetic",
    } });
    await db.externalRun.create({ data: { connectionId: sibling.id, externalId: "44", status: "FAILED", workflowId: "wf" } });
    await db.externalRun.create({ data: { connectionId: sibling.id, externalId: "45", status: "RUNNING" } });

    const scope = {
      tenantId, companyId, approvalId: randomUUID(), runId, runStepId: step.id, connectionId: conn.id, action: "PAUSE", targetId: "wf1",
    };
    const read = (s: Partial<typeof scope> = {}) => runWithTenant(tenantId, () => currentN8nAuthority({ ...scope, ...s }));
    const retry = { action: "RETRY", targetId: "41" };
    const stop = { action: "STOP", targetId: "42" };

    vi.stubEnv("N8N_RUN_AUTHORITY", "true");
    const pause = await read();
    expect(pause?.userId).toBe(userId);

    // Flag OFF: no retry or stop authority at all; PAUSE unchanged.
    vi.stubEnv("EXTERNAL_RETRY_STOP", "false");
    expect(await read(retry)).toBeNull();
    expect(await read(stop)).toBeNull();

    vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
    // The earlier PAUSE evidence keeps its exact revision with the flag ON.
    expect(await read()).toEqual(pause);
    const r1 = await read(retry);
    const s1 = await read(stop);
    expect(r1?.userId).toBe(userId);
    expect(s1?.userId).toBe(userId);
    // Separate authority per action and per execution.
    expect(new Set([pause?.revision, r1?.revision, s1?.revision]).size).toBe(3);
    expect(await read(retry)).toEqual(r1);

    // Only the state the action can mean; never another connection's or tenant's execution; TRIGGER never.
    expect(await read({ action: "RETRY", targetId: "42" })).toBeNull();
    expect(await read({ action: "STOP", targetId: "41" })).toBeNull();
    expect(await read({ action: "RETRY", targetId: "43" })).toBeNull();
    expect(await read({ action: "RETRY", targetId: "44" })).toBeNull();
    expect(await read({ action: "STOP", targetId: "45" })).toBeNull();
    expect((await read({ action: "RETRY", targetId: "44", connectionId: sibling.id }))?.userId).toBe(userId);
    expect(await read({ action: "RETRY", targetId: "missing" })).toBeNull();
    expect(await read({ action: "RETRY", targetId: "bad id" })).toBeNull();
    expect(await read({ action: "TRIGGER", targetId: "41" })).toBeNull();

    // An execution that changes state burns the pending review.
    await db.externalRun.update({ where: { connectionId_externalId: { connectionId: conn.id, externalId: "42" } }, data: { status: "COMPLETED" } });
    expect(await read(stop)).toBeNull();
    await db.externalRun.update({ where: { connectionId_externalId: { connectionId: conn.id, externalId: "42" } }, data: { status: "RUNNING" } });
    expect(await read(stop)).toEqual(s1);

    // An unrelated policy change in the tenant (a new agent, which bumps the
    // ONY-06 epoch) moves only the epoch: the RETRY review burns, PAUSE does not.
    await db.agent.create({ data: { companyId, name: "Bystander", role: "ops", systemPrompt: "test", tools: [] } });
    expect(await read()).toEqual(pause);
    const r2 = await read(retry);
    expect(r2?.userId).toBe(userId);
    expect(r2?.revision).not.toBe(r1?.revision);
    // Demote and restore: no authority while demoted, and the epoch moves again.
    await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
    expect(await read(retry)).toBeNull();
    await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
    expect(await read()).toEqual(pause);
    const r3 = await read(retry);
    expect(r3?.revision).not.toBe(r2?.revision);

    // The review pin carries the action: a RETRY review never matches as STOP.
    const fresh = await db.externalConnection.findUniqueOrThrow({ where: { id: conn.id } });
    const pin = await runWithTenant(tenantId, () => pinN8n(fresh, { ...scope, ...retry }));
    expect(pin?.userId).toBe(userId);
    const row = { id: scope.approvalId, runId, metadata: { connectionId: conn.id, action: "RETRY", targetId: "41", n8n: pin } };
    const review = { approvalId: row.id, runId, userId, connectionId: conn.id, targetId: "41", action: "RETRY" as const, revision: pin!.revision };
    const match = (r: typeof row, v: typeof review | { action: "STOP" } & Omit<typeof review, "action">) =>
      runWithTenant(tenantId, () => matchesN8n(r, { userId, tenantId }, companyId, fresh, v as typeof review));
    expect(await match(row, review)).toBe(true);
    expect(await match(row, { ...review, action: "STOP" })).toBe(false);
    expect(await match({ ...row, metadata: { ...row.metadata, action: "STOP" } }, { ...review, action: "STOP" })).toBe(false);
    // Once the failed execution is retried (now RUNNING), the RETRY review is gone.
    await db.externalRun.update({ where: { connectionId_externalId: { connectionId: conn.id, externalId: "41" } }, data: { status: "RUNNING" } });
    expect(await match(row, review)).toBe(false);

    vi.stubEnv("EXTERNAL_RETRY_STOP", "false");
    expect(await runWithTenant(tenantId, () => pinN8n(fresh, { ...scope, ...stop }))).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  }, 60_000);
});
