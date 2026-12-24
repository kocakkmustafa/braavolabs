import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const box = vi.hoisted(() => ({ rows: [] as unknown[][], fail: false, users: [] as { id: string; tenantId: string }[], tenants: [] as { id: string }[], scope: "" }));
vi.mock("../logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../tenant-context", () => ({ runWithTenant: (id: string, work: () => unknown) => { box.scope = id; return work(); } }));
vi.mock("../db", () => ({
  prisma: { user: { findMany: vi.fn(async () => box.users) },
    tenant: { findMany: vi.fn(async ({ where, take }: any) => box.tenants.filter(t => t.id > where.id.gt).slice(0, take)) } },
  tenantTx: async (work: (tx: unknown) => unknown) => work({ $executeRaw: async (_sql: unknown, ...values: unknown[]) => {
    if (box.fail) throw new Error("down");
    box.rows.push([box.scope, ...values]);
  } }),
}));
import { prisma } from "../db";
import { countNotificationAttempts, measureRunCpu } from "../hosted-usage";

const burn = (ms: number) => { const from = process.cpuUsage(); while (process.cpuUsage(from).user < ms * 1000) Math.sqrt(Math.random()); };
beforeEach(() => { box.rows = []; box.fail = false; box.users = []; box.tenants = []; vi.stubEnv("HOSTED_USAGE_METER", "true"); });
afterEach(() => vi.unstubAllEnvs());

describe("EK4-06 hosted usage", () => {
  it.each(["", "false", "1", "TRUE"])("the switch at %j reads and writes nothing", async value => {
    vi.stubEnv("HOSTED_USAGE_METER", value);
    vi.mocked(prisma.user.findMany).mockClear();
    vi.mocked(prisma.tenant.findMany).mockClear();
    vi.resetModules();
    const { sampleStoredBytes } = await import("../hosted-usage");
    expect(await measureRunCpu("t1", async () => { burn(5); return 7; })).toBe(7);
    await countNotificationAttempts(["u1"]);
    await sampleStoredBytes();
    expect(box.rows).toEqual([]);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    expect(prisma.tenant.findMany).not.toHaveBeenCalled();
  });

  it("books the CPU time of a run to its tenant, and passes result and error through", async () => {
    await measureRunCpu("t1", async () => burn(30));
    expect(box.rows).toHaveLength(1);
    const [scope, tenant, metric, amount] = box.rows[0];
    expect([scope, tenant, metric]).toEqual(["t1", "t1", "cpu_micros"]);
    expect(Number(amount)).toBeGreaterThanOrEqual(30_000);
    const broken = new Error("the job's own error");
    await expect(measureRunCpu("t1", async () => { burn(5); throw broken; })).rejects.toBe(broken);
    expect(box.rows).toHaveLength(2);
    expect(await measureRunCpu(undefined, async () => 3)).toBe(3); // no tenant on the job: nobody to book it to
    expect(box.rows).toHaveLength(2);
  });

  it("shares the time between runs that are active together and never books more than was used", async () => {
    const from = process.cpuUsage();
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    await Promise.all([
      measureRunCpu("t1", async () => { await gate; }),
      measureRunCpu("t2", async () => { burn(60); release(); }),
    ]);
    const used = process.cpuUsage(from);
    const of = (tenant: string) => Number(box.rows.find(r => r[1] === tenant)![3]);
    expect(of("t1")).toBeGreaterThanOrEqual(25_000);
    expect(of("t2")).toBeGreaterThanOrEqual(25_000);
    expect(of("t1") + of("t2")).toBeLessThanOrEqual(used.user + used.system);
  });

  it("counts notifications per tenant of the person, and an unknown person for nobody", async () => {
    box.users = [{ id: "u1", tenantId: "t1" }, { id: "u2", tenantId: "t2" }];
    await countNotificationAttempts(["u1", "u1", "u2", "gone"]);
    expect(box.rows).toEqual([["t1", "t1", "notification_attempts", 2n, expect.anything()], ["t2", "t2", "notification_attempts", 1n, expect.anything()]]);
  });

  it("a failed write never fails the work", async () => {
    box.fail = true;
    box.users = [{ id: "u1", tenantId: "t1" }];
    box.tenants = [{ id: "t1" }];
    vi.resetModules();
    const { sampleStoredBytes } = await import("../hosted-usage");
    expect(await measureRunCpu("t1", async () => { burn(5); return "done"; })).toBe("done");
    await expect(countNotificationAttempts(["u1"])).resolves.toBeUndefined();
    await expect(sampleStoredBytes()).resolves.toBeUndefined();
    // A day with a failure is tried again at the next sweep; a complete one is not.
    box.fail = false;
    await sampleStoredBytes();
    await sampleStoredBytes();
    expect(box.rows).toHaveLength(1);
  });

  it("samples every tenant, also beyond one page", async () => {
    box.tenants = Array.from({ length: 1001 }, (_, i) => ({ id: `t${String(i).padStart(4, "0")}` }));
    vi.resetModules();
    const { sampleStoredBytes } = await import("../hosted-usage");
    await sampleStoredBytes(new Date("2026-12-24T23:30:00Z"));
    expect(new Set(box.rows.map(r => r[0])).size).toBe(1001);
  });
});
