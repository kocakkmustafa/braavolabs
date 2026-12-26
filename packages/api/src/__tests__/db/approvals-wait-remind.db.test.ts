/** OTO-02 (APPROVALS_WAIT): one quiet reminder a day of the cards that wait. Real PostgreSQL; the push service is a spy. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";
import { runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const notifyUser = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => undefined));
vi.mock("../../services/push", () => ({ notifyUser, notifyTenantUsers: vi.fn(async () => undefined) }));

(hasTestDb ? describe : describe.skip)("the daily reminder (real Postgres)", () => {
  let db: PrismaClient, seed: Seed;
  const tenants: string[] = [];
  // 07:30 UTC: half past ten in Istanbul, half past three in New York, half past four in the afternoon in Tokyo.
  const NOW = new Date("2027-03-10T07:30:00Z");
  const later = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);

  const person = async (pref: Record<string, unknown> | null, role: "ADMIN" | "MEMBER" = "ADMIN", member = true) => {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId: seed.tenantId, email: `${id}@example.invalid`, role } });
    if (member) await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id, role: "MEMBER" } });
    if (pref) await db.notificationPref.create({ data: { userId: id, timeZone: "Europe/Istanbul", ...pref } });
    return id;
  };
  const card = async (hoursOld: number, data: Record<string, unknown> = {}) => db.approval.create({ data: { tenantId: seed.tenantId,
    runId: await seedRun(db, seed, "WAITING_APPROVAL"), type: "SPEND", status: "PENDING", description: "a private sentence", openEnded: true,
    createdAt: later(-hoursOld), ...data } as never });
  const remind = async (now = NOW) => {
    const { remindOfWaiting } = await import("../../modules/approval/reminder");
    return runWithoutTenant("test:oto-02", () => remindOfWaiting({ now, tenantIds: [seed.tenantId] }));
  };
  const told = () => notifyUser.mock.calls.map(c => c[0]);

  beforeAll(() => { db = makeClient(); });
  beforeEach(async () => {
    notifyUser.mockClear();
    seed = await seedTenant(db, "waitremind");
    tenants.push(seed.tenantId);
  });
  afterAll(async () => { await dropTenants(db, tenants); await db.$disconnect(); });

  it("names the number and the oldest card, not its words; once a day, also with several processes", async () => {
    const who = await person({});
    await card(20);
    const oldest = await card(300);
    const done = await Promise.all([remind(), remind(), remind()]);
    expect(done.reduce((sum, d) => sum + d.sent, 0)).toBe(1);
    expect(notifyUser).toHaveBeenCalledExactlyOnceWith(who, "approval", expect.objectContaining({ quiet: true, data: { kind: "approval", id: oldest.id },
      localized: { title: "push.waitingTitle", body: "push.waitingBody", parameters: { count: 2 } } }));
    expect(JSON.stringify(notifyUser.mock.calls)).not.toContain("private");
    await remind(later(3));
    expect(notifyUser).toHaveBeenCalledTimes(1);
    await remind(later(24));
    expect(notifyUser).toHaveBeenCalledTimes(2);
  });

  it("only by day on the person's own clock, and only with a zone", async () => {
    await card(30);
    await person({ timeZone: null });
    await person(null);
    await person({ timeZone: "America/New_York" });
    await person({ timeZone: "Mars/Base" });
    const tokyo = await person({ timeZone: "Asia/Tokyo" });
    expect(await remind()).toEqual({ sent: 1, failed: 1 });
    expect(told()).toEqual([tokyo]);
    await remind(later(2)); // 18:30 in Tokyo, 05:30 in New York
    expect(notifyUser).toHaveBeenCalledTimes(1);
  });

  it("a zone further west does not bring the same day a second time", async () => {
    await card(60);
    const who = await person({ timeZone: "Pacific/Kiritimati" }); // UTC+14
    await remind(new Date("2027-03-10T20:00:00Z")); // the 11th, ten in the morning
    expect(told()).toEqual([who]);
    await db.notificationPref.updateMany({ where: { userId: who }, data: { timeZone: "Pacific/Honolulu" } });
    await remind(new Date("2027-03-10T23:00:00Z")); // the 10th, one in the afternoon
    expect(notifyUser).toHaveBeenCalledTimes(1);
  });

  it("nobody who switched it off, cannot decide or is not in the company; nothing for new, decided or time-limited cards", async () => {
    await person({ approvalReminders: false });
    await person({ approvals: false });
    await person({}, "ADMIN", false);
    const { roleCan } = await import("../../lib/rbac");
    const member = await person({}, "MEMBER");
    const admin = await person({});
    const other = await seedTenant(db, "waitremind2");
    tenants.push(other.tenantId);
    await db.approval.create({ data: { tenantId: other.tenantId, runId: await seedRun(db, other, "WAITING_APPROVAL"), type: "SPEND", status: "PENDING",
      description: "x", openEnded: true, createdAt: later(-90) } });
    await card(2);
    await card(30, { status: "REJECTED" });
    await card(12, { openEnded: false });
    expect(await remind()).toEqual({ sent: 0, failed: 0 });
    // Nothing waited, so the day is not used up.
    await card(9);
    await remind(later(1));
    expect(told().sort()).toEqual([admin, ...(roleCan("MEMBER", "approval:decide") ? [member] : [])].sort());
  });
});
