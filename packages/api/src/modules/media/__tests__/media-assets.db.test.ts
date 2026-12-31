import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

const DAY = 24 * 60 * 60 * 1000;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("a made-up picture")]);

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("pictures an agent made (Postgres, Redis)", () => {
  let db: PrismaClient;
  let server: Server;
  let base = "";
  let mine: Seed;
  let theirs: Seed;
  let keepPicture: typeof import("../media-assets").keepPicture;
  let deleteExpiredMedia: typeof import("../media-assets").deleteExpiredMedia;

  /** A person of the tenant, in the company when a role there is given. */
  async function bearer(seed: Seed, inCompany?: "VIEWER") {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId: seed.tenantId, role: "OWNER", email: id + "@example.invalid", emailVerifiedAt: new Date() } });
    if (inCompany) await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id, role: inCompany } });
    return "Bearer " + jwt.sign({ userId: id, tenantId: seed.tenantId, role: "OWNER" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
  }
  const open = (id: string, authorization?: string) => fetch(`${base}/api/v1/media/assets/${id}`, { headers: authorization ? { authorization } : {} });

  beforeAll(async () => {
    db = makeClient();
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("JWT_SECRET", randomUUID() + randomUUID());
    ({ keepPicture, deleteExpiredMedia } = await import("../media-assets"));
    const { mediaRouter } = await import("../media.router");
    const { errorHandler } = await import("../../../middleware/error");
    const app = express();
    app.use("/api/v1/media", mediaRouter);
    app.use(errorHandler);
    await new Promise<void>(done => { server = app.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    mine = await seedTenant(db, "pictures");
    theirs = await seedTenant(db, "pictures-other");
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    server?.closeAllConnections();
    if (server) await new Promise<void>(done => server.close(() => done()));
    await dropTenants(db, [mine, theirs].filter(Boolean).map(s => s.tenantId));
    await db.$disconnect();
  });

  it("a kept picture is opened by the members of its company, unchanged, for 30 days, and by nobody else", async () => {
    const kept = (await keepPicture(mine, JPEG.toString("base64")))!;
    expect(kept).toMatchObject({ mime: "image/jpeg", sizeBytes: JPEG.length });
    expect(Math.abs(kept.expiresAt.getTime() - Date.now() - 30 * DAY)).toBeLessThan(5 * 60_000);

    const member = await bearer(mine, "VIEWER");
    const res = await open(kept.mediaId, member);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(JPEG)).toBe(true);
    expect(Object.fromEntries(["content-type", "x-content-type-options", "cache-control", "content-disposition"].map(h => [h, res.headers.get(h)])))
      .toEqual({ "content-type": "image/jpeg", "x-content-type-options": "nosniff", "cache-control": "private, no-store", "content-disposition": "inline" });

    expect((await open(kept.mediaId)).status).toBe(401);
    for (const [who, authorization] of [["owner of the workspace, not in the company", await bearer(mine)], ["another workspace", await bearer(theirs, "VIEWER")]] as const) {
      const refused = await open(kept.mediaId, authorization);
      expect(refused.status, who).toBe(404);
      expect(await refused.text(), who).not.toContain("picture\"}");
    }
    expect((await open(randomUUID(), member)).status).toBe(404);

    await db.mediaAsset.update({ where: { id: kept.mediaId, tenantId: mine.tenantId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await open(kept.mediaId, member)).status).toBe(404);
  });

  it("keeps only a JPEG of at most 10 MB, and only for a company of the workspace", async () => {
    const count = () => db.mediaAsset.count({ where: { tenantId: { in: [mine.tenantId, theirs.tenantId] } } });
    const before = await count();
    const b64 = (b: Buffer) => b.toString("base64");
    expect(await keepPicture(mine, b64(Buffer.from("<html><script>alert(1)</script>")))).toBeNull();
    expect(await keepPicture(mine, "")).toBeNull();
    expect(await keepPicture(mine, b64(Buffer.concat([JPEG, Buffer.alloc(10 * 1024 * 1024 + 1 - JPEG.length)])))).toBeNull();
    expect(await keepPicture({ tenantId: mine.tenantId, companyId: theirs.companyId }, b64(JPEG))).toBeNull();
    expect(await count()).toBe(before);
    expect(await keepPicture(mine, b64(Buffer.concat([JPEG, Buffer.alloc(10 * 1024 * 1024 - JPEG.length)])))).toMatchObject({ sizeBytes: 10 * 1024 * 1024 });
  });

  it("the hourly pass deletes what is past its day, in every workspace, and nothing else", async () => {
    const ids: string[] = [];
    for (const seed of [mine, theirs]) for (const past of [true, false]) {
      const { mediaId } = (await keepPicture(seed, JPEG.toString("base64")))!;
      if (past) await db.mediaAsset.update({ where: { id: mediaId, tenantId: seed.tenantId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      ids.push(mediaId);
    }
    expect(await deleteExpiredMedia()).toBeGreaterThanOrEqual(2);
    const left = await db.mediaAsset.findMany({ where: { id: { in: ids }, tenantId: { in: [mine.tenantId, theirs.tenantId] } }, select: { id: true } });
    expect(left.map(r => r.id).sort()).toEqual([ids[1], ids[3]].sort());
  });
});
