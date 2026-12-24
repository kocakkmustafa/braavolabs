import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();

// ENT-10 b: a pending n8n control review binds the connection's
// config_version (schema batch #777), so the real poller's bookkeeping writes
// (last_polled_at, status, cursor, last_error, updated_at) keep it, while any
// configuration change burns it. OTO-03 keeps binding the execution's state.
// Synthetic rows; the provider read is a stubbed adapter, no network.
describe.skipIf(!hasTestDb)("n8n review survives polls, not configuration changes", () => {
  const db = makeClient();
  const tenants: string[] = [];
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("binds config_version, not poll bookkeeping", async () => {
    const fetch = vi.fn(async () => { throw new Error("No provider traffic"); });
    vi.stubGlobal("fetch", fetch);
    const { pinN8n, matchesN8n } = await import("../../modules/external/n8n-approval");
    const { ADAPTERS, credentialsAad, pollConnection } = await import("../../modules/external/poller");
    const { encrypt } = await import("../../lib/encryption");
    const { runWithTenant, runWithoutTenant } = await import("../../lib/tenant-context");

    const seed = await seedTenant(db, "ent10b");
    tenants.push(seed.tenantId);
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
    const created = await db.externalConnection.create({ data: {
      tenantId, companyId, platform: "N8N", label: "n8n", baseUrl: "https://n8n.example.invalid", encryptedCredentials: "pending",
    } });
    await db.externalConnection.update({ where: { id: created.id }, data: {
      encryptedCredentials: encrypt("SYNTHETIC-KEY", credentialsAad(tenantId, created.id)),
    } });
    await db.externalRun.create({ data: { connectionId: created.id, externalId: "41", status: "FAILED", workflowId: "wf" } });
    const row = () => db.externalConnection.findUniqueOrThrow({ where: { id: created.id } });
    const version = async () => (await row()).configVersion;

    vi.stubEnv("N8N_RUN_AUTHORITY", "true");
    vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
    const review = async (action: "PAUSE" | "RETRY", targetId: string) => {
      const approvalId = randomUUID();
      const scope = { tenantId, companyId, approvalId, runId, runStepId: step.id, connectionId: created.id, action, targetId };
      const pin = await runWithTenant(tenantId, async () => pinN8n(await row(), scope));
      expect(pin?.userId).toBe(userId);
      const approval = { id: approvalId, runId, metadata: { connectionId: created.id, action, targetId, n8n: pin } };
      const submitted = { approvalId, runId, userId, connectionId: created.id, targetId, action, revision: pin!.revision };
      return async () => runWithTenant(tenantId, async () =>
        matchesN8n(approval, { userId, tenantId }, companyId, await row(), submitted));
    };
    const pause = await review("PAUSE", "wf1");
    const retry = await review("RETRY", "41");
    expect(await pause()).toBe(true);
    expect(await retry()).toBe(true);
    const v0 = await version();

    // Real poller, success path: status, cursor, last_polled_at and a new mirrored execution.
    const fetchExecutions = vi.spyOn(ADAPTERS.N8N, "fetchExecutions").mockResolvedValue({
      executions: [{ externalId: "41", status: "FAILED" }, { externalId: "50", status: "RUNNING" }],
      cursor: "50",
    });
    const poll = async () => runWithoutTenant("cron:external-poller", async () => pollConnection(await row()));
    const beforePoll = await row();
    await new Promise(r => setTimeout(r, 5));
    await poll();
    expect(fetchExecutions).toHaveBeenCalledTimes(1);
    expect(fetchExecutions.mock.calls[0][0].apiKey).toBe("SYNTHETIC-KEY");
    const polled = await row();
    expect(polled).toMatchObject({ status: "ACTIVE", cursor: "50", lastError: null });
    expect(polled.lastPolledAt).not.toBeNull();
    expect(polled.updatedAt.getTime()).toBeGreaterThan(beforePoll.updatedAt.getTime());
    expect(polled.configVersion).toBe(v0);
    expect(await pause()).toBe(true);
    expect(await retry()).toBe(true);

    // Real poller, provider error path: status ERROR and last_error.
    fetchExecutions.mockRejectedValueOnce(new Error("synthetic provider failure"));
    await poll();
    expect(await row()).toMatchObject({ status: "ERROR", lastError: "synthetic provider failure", configVersion: v0 });
    expect(await pause()).toBe(true);
    expect(await retry()).toBe(true);

    // OTO-03 kept: a poll that changes the execution's state burns only the RETRY review.
    fetchExecutions.mockResolvedValueOnce({ executions: [{ externalId: "41", status: "COMPLETED" }], cursor: "51" });
    await poll();
    expect(await version()).toBe(v0);
    expect(await retry()).toBe(false);
    expect(await pause()).toBe(true);

    // Any configuration change burns: label, poll interval, credentials, base URL, disable/re-enable (ABA).
    const changes: Record<string, unknown>[] = [
      { label: "renamed" }, { pollIntervalSec: 600 },
      { encryptedCredentials: encrypt("SYNTHETIC-KEY", credentialsAad(tenantId, created.id)) },
      { baseUrl: "https://n8n-2.example.invalid" },
    ];
    for (const data of changes) {
      const fresh = await review("PAUSE", "wf1");
      const before = await version();
      await db.externalConnection.update({ where: { id: created.id }, data });
      expect(await version()).not.toBe(before);
      expect(await fresh()).toBe(false);
    }
    const aba = await review("PAUSE", "wf1");
    await db.externalConnection.update({ where: { id: created.id }, data: { enabled: false } });
    await db.externalConnection.update({ where: { id: created.id }, data: { enabled: true } });
    expect(await aba()).toBe(false);
    // The server alone maintains the version.
    await expect(db.externalConnection.update({ where: { id: created.id }, data: { configVersion: 1n } }))
      .rejects.toThrow(/config_version is server-maintained/);

    // Company scope and platform changes burn (and drop authority while they hold).
    const otherCompany = await db.company.create({
      data: { id: randomUUID(), tenantId, name: "Co-2", slug: "ent10b-" + tenantId.slice(0, 8), status: "ACTIVE" },
    });
    for (const [away, back] of [[{ companyId: otherCompany.id }, { companyId }], [{ companyId: null }, { companyId }], [{ platform: "MAKE" as const }, { platform: "N8N" as const }]]) {
      const fresh = await review("PAUSE", "wf1");
      await db.externalConnection.update({ where: { id: created.id }, data: away });
      expect(await fresh()).toBe(false);
      await db.externalConnection.update({ where: { id: created.id }, data: back });
      expect(await fresh()).toBe(false);
    }

    // Delete and re-insert under the same id with identical configuration: a new version, the review burns.
    const before = await row();
    const reinserted = await review("PAUSE", "wf1");
    await db.externalRun.deleteMany({ where: { connectionId: created.id } });
    await db.externalConnection.delete({ where: { id: created.id } });
    await db.externalConnection.create({ data: {
      id: created.id, tenantId, companyId, platform: "N8N", label: before.label, baseUrl: before.baseUrl,
      encryptedCredentials: before.encryptedCredentials, pollIntervalSec: before.pollIntervalSec,
    } });
    expect(await version()).not.toBe(before.configVersion);
    expect(await reinserted()).toBe(false);

    expect(fetch).not.toHaveBeenCalled();
  }, 60_000);
});
