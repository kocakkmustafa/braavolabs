import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { runWithTenant } from "../../../lib/tenant-context";

vi.mock("../../../lib/queue", () => ({ runQueue: {}, scheduleQueue: {}, createWorker: vi.fn() }));
vi.mock("../../../lib/redis", () => ({ redis: {} }));
bindEnvToTestDb();

it.skipIf(!hasTestDb)("uses durable scheduled run identities, resets on success and never pauses twice", async () => {
  const { stopForScheduledFailures } = await import("../runner");
  const owner = makeClient();
  const scope = await seedTenant(owner, "failure");
  const { tenantId, companyId, pipelineId } = scope;
  let tick = 0;
  const run = (status: "FAILED" | "COMPLETED", trigger = "scheduled") =>
    owner.run.create({ data: { pipelineId, tenantId, workspaceId: companyId, trigger, status,
      createdAt: new Date(++tick * 1000), completedAt: new Date(tick * 1000 + 1) } });
  const check = (since = 0) => runWithTenant(tenantId, () => stopForScheduledFailures(scope,
    async () => ({ threshold: 2, activeSince: new Date(since) })));
  const enabled = async () => (await owner.pipeline.findUniqueOrThrow({ where: { id: pipelineId } })).enabled;
  try {
    await owner.pipeline.update({ where: { id: pipelineId }, data: { trigger: "SCHEDULED", schedule: "0 9 * * *" } });
    await run("FAILED");
    await run("FAILED", "manual");
    expect(await check()).toBe(false);
    expect(await check()).toBe(false);
    await run("COMPLETED");
    await run("FAILED");
    expect(await check()).toBe(false);
    await run("FAILED");
    expect(await check(5000)).toBe(false);
    expect(await enabled()).toBe(true);
    expect(await check()).toBe(true);
    expect(await check()).toBe(true);
    expect(await enabled()).toBe(false);
    const pauses = await owner.activityLog.findMany({ where: { tenantId, resourceId: pipelineId, action: "pipeline.schedule.pause" } });
    expect(pauses).toHaveLength(1);
    expect(pauses[0].details).toEqual({ reason: "consecutive_failures", threshold: 2, consecutiveFailures: 2 });
  } finally {
    await dropTenants(owner, [tenantId]);
    await owner.$disconnect();
  }
}, 20000);
