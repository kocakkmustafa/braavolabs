/**
 * A real PostgreSQL receipt, with Stripe signature verification and the
 * downstream tenant lookup stubbed. No provider requests or plan changes.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Prisma, PrismaClient } from "@prisma/client";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { barrier, bindEnvToTestDb, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();
const { lookup, afterRead } = vi.hoisted(() => ({ lookup: vi.fn(), afterRead: vi.fn() }));
vi.mock("../../lib/db", async (load) => {
  const { prisma } = await load<typeof import("../../lib/db")>();
  const events = prisma.stripeWebhookEvent;
  const stripeWebhookEvent = {
    createMany: events.createMany,
    updateMany: events.updateMany,
    async findUnique(args: Prisma.StripeWebhookEventFindUniqueArgs) {
      const row = await events.findUnique(args);
      await afterRead();
      return row;
    },
  };
  return { prisma: { stripeWebhookEvent, tenant: { findFirst: lookup } } };
});
vi.mock("../../lib/redis", () => ({
  redis: { set: vi.fn().mockResolvedValue(null), del: vi.fn().mockResolvedValue(1) },
}));
vi.mock("../../config/env", () => ({
  env: { NODE_ENV: "test", STRIPE_SECRET_KEY: "stub", STRIPE_WEBHOOK_SECRET: "stub" },
}));
vi.mock("../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../middleware/auth", () => ({ authMiddleware: vi.fn() }));
vi.mock("../../middleware/require-permission", () => ({ requirePermission: () => vi.fn() }));
vi.mock("@ai-company-os/integrations", () => ({
  constructWebhookEvent: (_config: unknown, body: Buffer) => JSON.parse(body.toString()),
}));

describe.skipIf(!hasTestDb)("Stripe webhook admission", () => {
  const type = "invoice.payment_failed";
  const ids: string[] = [];
  let db: PrismaClient;
  let server: http.Server;
  let url: string;
  let stripeEventId: string;

  beforeAll(async () => {
    db = makeClient();
    const { stripeWebhookRouter } = await import("../../modules/billing/router");
    const app = express();
    app.use(stripeWebhookRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/stripe`;
  });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.stripeWebhookEvent.deleteMany({ where: { stripeEventId: { in: ids } } });
    await db.$disconnect();
  });
  beforeEach(() => {
    lookup.mockReset().mockResolvedValue(null);
    afterRead.mockReset();
    stripeEventId = `evt_${randomUUID()}`;
    ids.push(stripeEventId);
  });

  async function deliver() {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": "stub" },
      body: JSON.stringify({ id: stripeEventId, type, data: { object: { customer: "stub" } } }),
    });
    return { status: response.status, body: await response.json() };
  }

  function seed(createdAt: Date) {
    return db.stripeWebhookEvent.create({
      data: { stripeEventId, type, rawPayload: { original: true }, createdAt },
    });
  }

  it.each(["missing", "stale"])("admits only one overlapping delivery with a %s receipt", async (state) => {
    const original = state === "stale" ? await seed(new Date(Date.now() - 121_000)) : null;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    lookup.mockImplementationOnce(async () => {
      entered();
      await gate;
      return null;
    });

    const first = deliver();
    try {
      await Promise.race([started, first]);
      const second = await deliver();
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(second.status).toBe(503);
    } finally {
      release();
      await first;
    }
    expect((await first).status).toBe(200);
    const row = await db.stripeWebhookEvent.findUniqueOrThrow({ where: { stripeEventId } });
    expect(row.processedAt).toBeInstanceOf(Date);
    if (original) {
      expect(row.createdAt).toEqual(original.createdAt);
      expect(row.rawPayload).toEqual(original.rawPayload);
    }
    expect(await deliver()).toEqual({ status: 200, body: { received: true, duplicate: true } });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("allows just one retry after both workers read the same expired claim", async () => {
    await seed(new Date(Date.now() - 121_000));
    afterRead.mockImplementation(barrier(2));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    lookup.mockImplementationOnce(async () => { await gate; return null; });
    const attempts = [deliver(), deliver()];
    try {
      // Keep the winner open until the loser replies, so processedAt alone
      // cannot protect the second write.
      expect((await Promise.race(attempts)).status).toBe(503);
    } finally {
      release();
      await Promise.all(attempts);
    }
    expect((await Promise.all(attempts)).map((r) => r.status).sort()).toEqual([200, 503]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed attempt retryable and admits it again after expiry", async () => {
    lookup.mockRejectedValueOnce(new Error("synthetic handler failure"));
    expect((await deliver()).status).toBe(500);
    expect((await deliver()).status).toBe(503);
    const failed = await db.stripeWebhookEvent.findUniqueOrThrow({ where: { stripeEventId } });
    expect(failed.processedAt).toBeNull();
    await db.stripeWebhookEvent.update({
      where: { stripeEventId },
      data: { resultSummary: { claimedAtMs: Date.now() - 121_000 } },
    });
    expect(await deliver()).toEqual({ status: 200, body: { received: true } });
    expect((await deliver()).body.duplicate).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("does not let a late completion seal a newer attempt", async () => {
    const replacement = { claimedAtMs: Date.now() + 121_000 };
    lookup.mockImplementationOnce(async () => {
      await db.stripeWebhookEvent.update({
        where: { stripeEventId }, data: { resultSummary: replacement },
      });
      return null;
    });
    await deliver();
    const row = await db.stripeWebhookEvent.findUniqueOrThrow({ where: { stripeEventId } });
    expect(row.processedAt).toBeNull();
    expect(row.resultSummary).toEqual(replacement);
  });

  it("does not reclaim over a completion between reading and renewing", async () => {
    await seed(new Date(Date.now() - 121_000));
    afterRead.mockImplementationOnce(async () => {
      await db.stripeWebhookEvent.update({
        where: { stripeEventId }, data: { processedAt: new Date() },
      });
    });
    expect((await deliver()).status).toBe(503);
    expect((await deliver()).body.duplicate).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("leaves delivery retryable when the receipt read fails", async () => {
    await seed(new Date(Date.now() - 121_000));
    afterRead.mockRejectedValueOnce(new Error("synthetic read failure"));
    expect((await deliver()).status).toBe(503);
    expect(lookup).not.toHaveBeenCalled();
    expect(await deliver()).toEqual({ status: 200, body: { received: true } });
  });

  it("does not acknowledge a recent open receipt as completed", async () => {
    await seed(new Date());
    expect((await deliver()).status).toBe(503);
    expect(lookup).not.toHaveBeenCalled();
  });
});
