/**
 * SMALL-3: `push_sessions.expires_at` and `run_steps.created_at` are `timestamp WITHOUT time zone` and hold UTC wall-clock
 * values. Raw SQL that passes a JS Date or compares with clock_timestamp() lets PostgreSQL convert with the SESSION time zone:
 * ended push authority stayed valid for hours (or live authority ended early), and the month's edge moved in the models
 * overview and the agent performance page. Real Postgres, production code path, once per session time zone; with
 * TEST_RUNTIME_DATABASE_URL the code runs as `aicos_app` (TEST_DATABASE_URL unset: skipped locally).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

const zones = ["UTC", "Europe/Istanbul", "America/Los_Angeles", "Pacific/Auckland"];
const d = hasTestDb ? describe : describe.skip;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

for (const zone of zones) {
  d(`raw time comparisons on a ${zone} database session (real Postgres)`, () => {
    let db: PrismaClient;
    let appPrisma: PrismaClient;
    let push: typeof import("../../lib/pushOwnership");
    let ctx: typeof import("../../lib/tenant-context");
    let overview: typeof import("../../modules/company/models-overview");
    let dashboardRouter: typeof import("../../modules/dashboard/router").dashboardRouter;
    let savedUrl: string | undefined;
    const tenants: string[] = [];

    beforeAll(async () => {
      savedUrl = process.env.DATABASE_URL;
      bindEnvToTestDb();
      // Every connection of the code under test starts in this time zone (libpq startup option).
      const u = new URL(process.env.DATABASE_URL!);
      u.searchParams.set("options", `-c TimeZone=${zone}`);
      process.env.DATABASE_URL = u.toString();
      db = makeClient();
      vi.resetModules(); // a fresh Prisma pool per zone: the zone is fixed when a connection opens
      push = await import("../../lib/pushOwnership");
      ctx = await import("../../lib/tenant-context");
      overview = await import("../../modules/company/models-overview");
      ({ dashboardRouter } = await import("../../modules/dashboard/router"));
      ({ prisma: appPrisma } = await import("../../lib/db"));
      const [{ TimeZone }] = await appPrisma.$queryRaw<Array<{ TimeZone: string }>>`SHOW timezone`;
      expect(TimeZone).toBe(zone);
    });
    afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
    afterAll(async () => {
      await dropTenants(db, tenants);
      await db.$disconnect();
      await appPrisma?.$disconnect();
      if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
    });

    async function owner(): Promise<{ seed: Seed; userId: string }> {
      const seed = await seedTenant(db, "stz");
      tenants.push(seed.tenantId);
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@probe.invalid`, passwordHash: "test-only", name: "probe", role: "OWNER" } });
      await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId, role: "MEMBER" } });
      return { seed, userId };
    }

    describe("push ownership", () => {
      const at = (offsetMs: number) => new Date(Date.now() + offsetMs);
      /** The ORM is not affected by the session time zone: it writes and reads this column as UTC wall-clock time. */
      const setExpiry = (id: string, expiresAt: Date) => db.pushSession.update({ where: { id }, data: { expiresAt } });
      const stored = async (id: string) => (await db.pushSession.findUnique({ where: { id } }))?.expiresAt.getTime() ?? null;

      async function signedIn() {
        const { seed, userId } = await owner();
        const id = randomUUID();
        const actor = { userId, tenantId: seed.tenantId, pushSessionId: id };
        const inTenant = <T>(fn: () => Promise<T>) => ctx.runWithTenant(seed.tenantId, fn);
        const expiresAt = at(HOUR);
        expect(await inTenant(() => push.createPushSession(actor, id, expiresAt))).toBe(true);
        const pushToken = `ExponentPushToken[${randomUUID()}]`;
        const register = (revision: number) => inTenant(() => push.registerPushDevice(actor, { token: pushToken, revision, platform: "ios", locale: "en" }));
        return { actor, id, inTenant, expiresAt, pushToken, register };
      }

      it("stores a new and a renewed expiry as UTC wall-clock time, and a renewal never shortens it", async () => {
        const s = await signedIn();
        expect(await stored(s.id)).toBe(s.expiresAt.getTime());
        const later = at(2 * HOUR);
        expect(await s.inTenant(() => push.renewPushSession(s.actor, s.id, later))).toBe(true);
        expect(await stored(s.id)).toBe(later.getTime());
        expect(await s.inTenant(() => push.renewPushSession(s.actor, s.id, at(90 * MINUTE)))).toBe(true);
        expect(await stored(s.id)).toBe(later.getTime());
      });

      it("a session that still has one minute registers, changes locale, is listed and receives a push", async () => {
        const s = await signedIn();
        await setExpiry(s.id, at(MINUTE));
        await expect(s.register(1)).resolves.toEqual({ success: true, revision: 1 });
        expect(await s.inTenant(() => push.updatePushDeviceLocale(s.actor, s.pushToken, 1, "tr"))).toBe(true);
        const devices = await s.inTenant(() => push.currentPushDevices(s.actor.userId));
        expect(devices).toHaveLength(1);
        const sent: string[] = [];
        await s.inTenant(() => push.withCurrentPushDelivery(devices, async (live) => { sent.push(...live.map((x) => x.pushToken)); return []; }));
        expect(sent).toEqual([s.pushToken]);
        expect(await s.inTenant(() => push.renewPushSession(s.actor, s.id, at(HOUR)))).toBe(true);
      });

      it("a session that ended a minute ago has no authority left", async () => {
        const s = await signedIn();
        await s.register(1);
        const devices = await s.inTenant(() => push.currentPushDevices(s.actor.userId));
        expect(devices).toHaveLength(1);
        await setExpiry(s.id, at(-MINUTE));

        await expect(s.register(2)).rejects.toMatchObject({ statusCode: 409 });
        await expect(s.inTenant(() => push.updatePushDeviceLocale(s.actor, s.pushToken, 1, "tr"))).rejects.toMatchObject({ statusCode: 409 });
        expect(await s.inTenant(() => push.currentPushDevices(s.actor.userId))).toEqual([]);
        const send = vi.fn(async () => []);
        await s.inTenant(() => push.withCurrentPushDelivery(devices, send));
        expect(send).not.toHaveBeenCalled();
        expect(await s.inTenant(() => push.renewPushSession(s.actor, s.id, at(HOUR)))).toBe(false);
      });

      it("the clean-up removes an ended session and keeps a live one with its claim on the phone", async () => {
        const live = await signedIn();
        await live.register(1);
        await setExpiry(live.id, at(5 * MINUTE));
        const ended = await signedIn();
        await setExpiry(ended.id, at(-MINUTE));
        // The clean-up runs with a sign-in, in the declared system context.
        const next = await owner();
        await ctx.runWithoutTenant("small-3 test sign-in", () =>
          push.createPushSession({ userId: next.userId, tenantId: next.seed.tenantId }, randomUUID(), at(HOUR)));
        expect(await stored(ended.id)).toBeNull();
        expect(await stored(live.id)).not.toBeNull();
        expect(await live.inTenant(() => push.currentPushDevices(live.actor.userId))).toHaveLength(1);
      });
    });

    describe("the month's edge", () => {
      const monthStart = new Date(Date.UTC(2026, 4, 1));
      const NOW = new Date(Date.UTC(2026, 4, 1, 6)); // six hours into the month: every zone's shift crosses an edge

      async function steps() {
        const { seed, userId } = await owner();
        const runId = await seedRun(db, seed, "COMPLETED");
        const agentId = randomUUID();
        await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "probe", role: "writer", systemPrompt: "x", model: "claude-sonnet-4-5" } });
        const step = async (stepIndex: number, createdAt: Date, costUsd: string) => {
          const id = randomUUID();
          await db.runStep.create({ data: { id, runId, agentId, stepIndex, name: `s${stepIndex}`, status: "COMPLETED", reasoning: "probe", costUsd, createdAt } });
          await db.toolCall.create({ data: { id: randomUUID(), runStepId: id, toolName: `t${stepIndex}` } });
        };
        await step(0, new Date(monthStart.getTime() - MINUTE), "1");    // last month
        await step(1, new Date(monthStart.getTime() + MINUTE), "0.1");  // first minute of this month
        await step(2, new Date(NOW.getTime() - MINUTE), "0.01");        // just now
        await step(3, new Date(NOW.getTime() + MINUTE), "10");          // after `now`
        return { seed, userId };
      }

      it("models overview counts from the UTC month start up to now", async () => {
        const { seed } = await steps();
        const res = await ctx.runWithTenant(seed.tenantId, () => overview.buildModelsOverview(seed.tenantId, seed.companyId, NOW));
        expect(res.models.map((m) => Number(m.costThisMonthUsd))).toEqual([0.11]);
      });

      it("agent performance, usage and finance start their period at the UTC month start", async () => {
        const { seed, userId } = await steps();
        vi.stubEnv("TZ", zone); // the server process in that zone too: the month is UTC, not the machine's
        vi.useFakeTimers({ toFake: ["Date"], now: NOW });
        const get = (path: string): Promise<any> => {
          const layer = (dashboardRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods.get);
          const handler = layer.route.stack[layer.route.stack.length - 1].handle;
          return ctx.runWithTenant(seed.tenantId, () => new Promise((resolve, reject) => {
            void handler({ auth: { tenantId: seed.tenantId, userId, role: "OWNER" }, query: {}, params: {} }, { json: resolve }, reject);
          }));
        };
        const start = monthStart.toISOString();
        const { agents } = await get("/agent-performance");
        expect(agents).toHaveLength(1);
        // Steps 1, 2 and 3 are of this month (this page has no upper edge).
        expect(agents[0]).toMatchObject({ totalRuns: 3, totalToolCalls: 3, period: { start } });
        expect((await get("/usage")).period.start).toBe(start);
        expect((await get("/finance")).period.start).toBe(start);
      });
    });
  });
}
