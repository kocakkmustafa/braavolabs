/**
 * BRA-112 phase 2 with both switches ON: the real client of the API as aicos_app on a real Postgres whose policies went
 * through packages/db/scripts/rls-fail-closed.sql, with `app.rls_fail_closed` on and RLS_BIND_SYSTEM_SCOPE=true.
 *
 * It shows that the database really is shut in this run, so that the ordinary suites that run beside it in the same CI
 * step ("Row security fail-closed") prove their paths. Not a *.db.test.ts: the ordinary database runs have open policies.
 *   TEST_DATABASE_URL          the owner, seeds only
 *   TEST_RUNTIME_DATABASE_URL  aicos_app, with `options=-c app.rls_fail_closed=on`
 *   REQUIRE_RLS_FAIL_CLOSED=1  a missing variable is a failure, not a skip
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Seed } from "./db-harness";

const required = process.env.REQUIRE_RLS_FAIL_CLOSED === "1";
// Loaded only where this file is asked for: the unit job reads it too, and there the harness stops a CI run that has no database.
const harness = required ? await import("./db-harness") : null;
if (required) {
  it("is configured", () => {
    expect(harness?.hasRuntimeRoleDb).toBe(true);
    expect(process.env.RLS_BIND_SYSTEM_SCOPE).toBe("true");
  });
  harness!.bindEnvToTestDb();
}

describe.skipIf(!harness?.hasRuntimeRoleDb)("row security, fail-closed", () => {
  const { dropTenants, makeClient, seedTenant } = harness ?? ({} as typeof import("./db-harness"));
  let owner: PrismaClient;
  let a: Seed;
  let b: Seed;
  let lib: typeof import("../../lib/db");
  let ctx: typeof import("../../lib/tenant-context");
  const both = () => ({ where: { tenantId: { in: [a.tenantId, b.tenantId] } }, select: { tenantId: true } });

  beforeAll(async () => {
    owner = makeClient();
    a = await seedTenant(owner, "closed-a");
    b = await seedTenant(owner, "closed-b");
    lib = await import("../../lib/db");
    ctx = await import("../../lib/tenant-context");
  });
  afterAll(async () => {
    await dropTenants(owner, [a, b].filter(Boolean).map((s) => s.tenantId));
    await owner.$disconnect();
  });

  it("a query that passes the tenant layer by sees nothing and writes nothing", async () => {
    const rows = await lib.prisma.$queryRaw<unknown[]>`SELECT id FROM companies WHERE tenant_id IN (${a.tenantId}, ${b.tenantId})`;
    expect(rows).toEqual([]);
    expect(await lib.prisma.$executeRaw`UPDATE companies SET name = 'x' WHERE tenant_id = ${a.tenantId}`).toBe(0);
    expect(await owner.company.count({ where: { tenantId: { in: [a.tenantId, b.tenantId] } } })).toBe(2);
  });

  it("a tenant sees itself only, also without a tenant in the filter", async () => {
    const seen = await ctx.runWithTenant(a.tenantId, async () => await lib.prisma.company.findMany(both()));
    expect(seen).toEqual([{ tenantId: a.tenantId }]);
    const inside = await ctx.runWithTenant(a.tenantId, () => lib.tenantTx((tx) => tx.company.findMany(both())));
    expect(inside).toEqual([{ tenantId: a.tenantId }]);
  });

  it("a declared system path sees both, alone and in a transaction, and leaves no scope behind on the connection", async () => {
    await ctx.runWithoutTenant("test:rls-fail-closed", async () => {
      expect(await lib.prisma.company.findMany(both())).toHaveLength(2);
      expect(await lib.tenantTx((tx) => tx.company.findMany(both()))).toHaveLength(2);
    });
    const left = await Promise.all(Array.from({ length: 12 }, () => lib.prisma.$queryRaw<Array<{ open: boolean }>>`SELECT rls_open() AS open`));
    expect(left.flat().every((row) => row.open === false)).toBe(true);
  });

  it("a tenant inside a system path is held to itself again", async () => {
    const seen = await ctx.runWithoutTenant("test:rls-fail-closed", () => ctx.runWithTenant(b.tenantId, async () => await lib.prisma.company.findMany(both())));
    expect(seen).toEqual([{ tenantId: b.tenantId }]);
  });

  it("a person signs up, signs in and stays signed in over the real routes", async () => {
    const { redis } = await import("../../lib/redis");
    // Only the per-address counters of these routes: other files count in the same Redis at the same time.
    const counted = (await Promise.all(["rl:register:*", "rl:auth:login:*", "rl:refresh:*"].map((k) => redis.keys(k)))).flat();
    if (counted.length) await redis.del(...counted);
    const app = express();
    app.use(express.json());
    app.use("/auth", (await import("../../modules/auth/auth.router")).authRouter);
    app.use((await import("../../middleware/error")).errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const post = async (path: string, body: object) => {
      const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/auth${path}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: answer.status, body: await answer.json() as Record<string, any> };
    };
    const email = `${randomUUID()}@example.invalid`;
    const password = `Aa1${randomUUID()}`;
    try {
      const joined = await post("/register", { email, password, name: "Closed Test", tenantName: "Closed Test" });
      expect(joined.status, JSON.stringify(joined.body)).toBe(201);
      const back = await post("/login", { email, password });
      expect(back.status, JSON.stringify(back.body)).toBe(200);
      expect((await post("/refresh", { refreshToken: back.body.refreshToken ?? back.body.tokens?.refreshToken })).status).toBe(200);
    } finally {
      await new Promise((done) => server.close(done));
      const made = await owner.user.findMany({ where: { email }, select: { tenantId: true } });
      await dropTenants(owner, made.map((row) => row.tenantId));
    }
  });

  it("the receipt of a run that ends on the shared client still names the model of each step", async () => {
    const run = await owner.run.create({ data: { pipelineId: a.pipelineId, status: "RUNNING" } });
    await owner.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "one", status: "COMPLETED", reasoning: "test", output: { provider: "OPENAI", model: "gpt-test" } } });
    const { loadStepModels } = await import("../../modules/run/receipt");
    const read = (tenantId: string) => ctx.runWithTenant(tenantId, () => loadStepModels(lib.prisma as never, run.id, tenantId));
    expect(await read(a.tenantId)).toEqual([{ stepIndex: 0, status: "COMPLETED", provider: "OPENAI", model: "gpt-test" }]);
    expect(await read(b.tenantId)).toEqual([]);
  });

  it("the health check refuses this database when the API does not declare system paths", async () => {
    const { assertRlsSwitchesAgree } = await import("../../lib/rls-switches");
    const answer = await lib.prisma.$queryRaw`SELECT current_setting('app.rls_fail_closed', true) AS "failClosed"`;
    expect(() => assertRlsSwitchesAgree(answer, false)).toThrow(/RLS_BIND_SYSTEM_SCOPE/);
    expect(() => assertRlsSwitchesAgree(answer, true)).not.toThrow();
  });

  it("a worker that does not declare system paths fails its jobs here, it does not end them unseen", async () => {
    const { env } = await import("../../config/env");
    const { processRun, processScheduledTick } = await import("../../modules/pipeline/runner");
    const run = await owner.run.create({ data: { pipelineId: a.pipelineId, status: "PENDING" } });
    const job = (data: object) => ({ id: randomUUID(), data, opts: {}, attemptsMade: 0 }) as never;
    const before = env.RLS_BIND_SYSTEM_SCOPE;
    try {
      env.RLS_BIND_SYSTEM_SCOPE = false;
      await ctx.runWithoutTenant("test:blind-worker", async () => {
        await expect(processRun(job({ runId: run.id, tenantId: a.tenantId }))).rejects.toThrow(/RLS_BIND_SYSTEM_SCOPE/);
        await expect(processScheduledTick(job({ pipelineId: a.pipelineId }))).rejects.toThrow(/RLS_BIND_SYSTEM_SCOPE/);
      });
      env.RLS_BIND_SYSTEM_SCOPE = true;
      await ctx.runWithoutTenant("test:run-gone", () => processRun(job({ runId: randomUUID(), tenantId: a.tenantId })));
    } finally {
      env.RLS_BIND_SYSTEM_SCOPE = before;
    }
    expect((await owner.run.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("PENDING");
  });
});
