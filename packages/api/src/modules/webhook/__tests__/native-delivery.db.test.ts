/**
 * OTO-09 c (BRA-518) — a provider-native delivery whose run insert is committed although its reply is
 * lost, on real Postgres and real Redis. The route runs on the runtime connection (lib/db reads
 * DATABASE_URL: the restricted `aicos_app` role in CI's second pass, else the owner). Seeds and
 * assertions use the owner. Skips unless TEST_DATABASE_URL and TEST_REDIS_URL are set.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import type { PrismaClient } from "@prisma/client";
import type { Redis } from "ioredis";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "../../../__tests__/db/db-harness";

const h = vi.hoisted(() => ({ loseReply: false, enqueueRun: vi.fn() }));

// The real client; only the reply of a committed run insert can be lost.
vi.mock("../../../lib/db", async (original) => {
  const real = await original<typeof import("../../../lib/db")>();
  const run = new Proxy(real.prisma.run, {
    get: (t, p) => (p !== "create" ? Reflect.get(t, p) : async (args: never) => {
      const row = await t.create(args);
      if (h.loseReply) { h.loseReply = false; throw new Error("reply lost"); }
      return row;
    }),
  });
  return { ...real, prisma: new Proxy(real.prisma, { get: (t, p) => (p === "run" ? run : Reflect.get(t, p)) }) };
});
vi.mock("../../../lib/redis", async () => {
  const { Redis: Client } = await import("ioredis");
  return { redis: new Client(process.env.TEST_REDIS_URL!) };
});
vi.mock("../../pipeline/runner", () => ({ enqueueRun: h.enqueueRun }));

const SECRET = "synthetic-company-secret";
const d = hasTestDb && process.env.TEST_REDIS_URL ? describe : describe.skip;

d("OTO-09 c · native delivery on real Postgres and Redis", () => {
  let owner: PrismaClient;
  let redis: Redis;
  let a: Seed;
  let slug: string;
  let handler: (req: unknown, res: unknown, next: (err?: unknown) => void) => Promise<void>;

  beforeAll(async () => {
    bindEnvToTestDb();
    process.env.TRIGGER_ORIGIN_GATE = "true";
    owner = makeClient();
    a = await seedTenant(owner, "oto09c");
    const company = await owner.company.update({ where: { id: a.companyId }, data: { config: { webhookSecret: SECRET } } });
    slug = company.slug;
    await owner.pipeline.update({ where: { id: a.pipelineId }, data: { trigger: "WEBHOOK", enabled: true, config: { webhookEvents: ["push"] } } });
    ({ redis } = await import("../../../lib/redis"));
    const { webhookRouter } = await import("../router");
    const layer = (webhookRouter as any).stack.find((l: any) => l.route?.path === "/:companySlug/:event");
    handler = layer.route.stack.at(-1).handle;
  }, 120_000);

  afterAll(async () => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    const keys = a ? await redis.keys(`wh:native:${a.companyId}:*`) : [];
    if (keys.length) await redis.del(...keys);
    await redis?.quit();
    await dropTenants(owner, [a?.tenantId].filter(Boolean) as string[]);
    await owner?.$disconnect();
  });

  async function send(body: Buffer) {
    const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
    let err: unknown;
    const { runWithoutTenant } = await import("../../../lib/tenant-context");
    await runWithoutTenant("webhook:external", () => handler({
      params: { companySlug: slug, event: "push" }, body,
      headers: { "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", SECRET).update(body).digest("hex")}`, "x-github-event": "push" },
    }, res, (e) => { err = e; }));
    if (err) throw err;
    return { status: res.statusCode as number, body: res.body };
  }

  it("the first run is closed as FAILED and refunded, so only the retry's run can ever start", async () => {
    const body = Buffer.from(JSON.stringify({
      ref: "refs/heads/main", before: "a", after: "b", repository: { full_name: "acme/app", pushed_at: Math.floor(Date.now() / 1000) },
    }));
    h.loseReply = true;
    expect((await send(body)).status).toBe(503);
    const where = { pipelineId: a.pipelineId, tenantId: a.tenantId };
    const first = await owner.run.findMany({ where });
    expect(first.map((r) => [r.status, r.error])).toEqual([["FAILED", "enqueue_failed"]]);
    expect(h.enqueueRun).not.toHaveBeenCalled();

    const retry = await send(body);
    expect(retry.status).toBe(200);
    // What the pending sweeper would look at: the retry's run alone.
    const pending = await owner.run.findMany({ where: { ...where, status: "PENDING" } });
    expect(pending.map((r) => r.id)).toEqual(retry.body.triggeredRuns);
    expect(h.enqueueRun.mock.calls).toEqual([[pending[0].id]]);
    const meters = await owner.usageMeter.findMany({ where: { tenantId: a.tenantId, metric: "runs" } });
    expect(meters.map((x) => Number(x.value))).toEqual([1]);
    expect((await send(body)).body).toMatchObject({ duplicate: true });
  });
});
