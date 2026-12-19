/** E6: a terminal transition already holding the run lock wins over delayed operator messages. */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: vi.fn() }));

describe.skipIf(!hasTestDb || !redisUrl)("operator steering across run completion", () => {
  let db: ReturnType<typeof makeClient>;
  let seed: Seed;
  let base: string;
  const userId = randomUUID();
  const key = randomUUID();

  beforeAll(async () => {
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", redisUrl);
    const { runRouter } = await import("../../modules/run/router");
    const { errorHandler } = await import("../../middleware/error");
    const { prisma } = await import("../../lib/db");
    const { redis } = await import("../../lib/redis");
    db = makeClient();
    seed = await seedTenant(db, "steering");
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "MEMBER" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId } });
    const server = express().use(express.json(), runRouter, errorHandler).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      redis.disconnect();
      await dropTenants(db, [seed.tenantId]);
      await Promise.all([prisma.$disconnect(), db.$disconnect()]);
      vi.unstubAllEnvs();
    };
  });

  function send(runId: string, path: string) {
    const token = jwt.sign({ userId, tenantId: seed.tenantId, role: "MEMBER" }, key);
    return fetch(`${base}/${runId}/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ content: "check the draft" }),
    });
  }

  it.each(["steer", "chat"])(
    "does not enqueue /%s after a concurrent completion",
    async (path) => {
      const runId = await seedRun(db, seed, "RUNNING");
      let pending!: Promise<Response>;
      await db.$transaction(
        async (tx) => {
          // Hold a strong lock so even a stale writer must wait at the message FK.
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM runs WHERE id = ${runId} FOR UPDATE`;
          await tx.run.update({ where: { id: runId }, data: { status: "COMPLETED" } });
          pending = send(runId, path);
          // Commit only once PostgreSQL actually sees the competing request waiting.
          await vi.waitFor(
            async () => {
              // Use another connection so the activity snapshot includes newly opened route connections.
              const [row] = await db.$queryRaw<{ blocked: boolean }[]>`
                SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                  WHERE ${holder.pid}::int = ANY(pg_blocking_pids(pid))) AS blocked
              `;
              expect(row.blocked).toBe(true);
            },
            { timeout: 5000 },
          );
        },
        { timeout: 10000 },
      );

      const response = await pending;
      if (path === "steer") {
        expect(response.status).toBe(400);
        expect(await db.activityLog.count({ where: { resourceId: runId, action: "run.steer" } })).toBe(0);
      } else {
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({ queued: false });
        expect(await db.jobMessage.count({ where: { runId, authorUserId: userId } })).toBe(1);
      }
      expect(await db.steeringMessage.count({ where: { runId } })).toBe(0);
    },
    15000,
  );

  it("persists live guidance and its matching audit record", async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    const response = await send(runId, "steer");
    expect(response.status).toBe(201);
    const { id } = await response.json();
    expect(await db.steeringMessage.findUnique({ where: { id } })).toMatchObject({ runId, createdBy: userId });
    const entry = await db.activityLog.findFirst({ where: { tenantId: seed.tenantId, resourceId: runId, action: "run.steer" } });
    expect(entry?.details).toEqual({ steeringMessageId: id, targetAgentId: null });
  });
});
