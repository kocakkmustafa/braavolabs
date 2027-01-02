/** A started video is fetched once, by one server, into the row the agent was told of; until then nobody can open it, and never somebody outside its company. */
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, changeSchema, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.from("a made-up video")]);
const KEY = ["fake", "runway", "key"].join("-");
const ADDRESS = "https://videos.example.invalid/one.mp4?_jwt=made-up";

const download = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/ssrf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/ssrf")>();
  return { ...actual, safeExternalFetch: (...a: Parameters<typeof actual.safeExternalFetch>) => download(actual, ...a) };
});
const logged = vi.hoisted(() => [] as unknown[]);
vi.mock("../../../lib/logger", () => {
  const log = (...a: unknown[]) => { logged.push(a); };
  return { logger: { debug: log, info: log, warn: log, error: log, child: () => ({ debug: log, info: log, warn: log, error: log }) } };
});

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("a video an agent started (Postgres, Redis)", () => {
  let db: PrismaClient;
  let server: Server;
  let base = "";
  let mine: Seed;
  let theirs: Seed;
  let sister: Seed;
  let member = "";
  let kept: typeof import("../kept-video");
  let asked: Array<{ url: string; method: string; headers: Record<string, string> }>;
  let answer: () => Response | Promise<Response>;

  async function bearer(seed: Seed) {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId: seed.tenantId, role: "OWNER", email: id + "@example.invalid", emailVerifiedAt: new Date() } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id, role: "MEMBER" } });
    return "Bearer " + jwt.sign({ userId: id, tenantId: seed.tenantId, role: "OWNER" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
  }
  const realFetch = globalThis.fetch;
  const open = (id: string, authorization = member) => realFetch(`${base}/api/v1/media/assets/${id}`, { headers: { authorization } });
  const row = (id: string) => db.mediaAsset.findUniqueOrThrow({ where: { id, tenantId: mine.tenantId } });
  const set = (id: string, data: object) => db.mediaAsset.update({ where: { id, tenantId: mine.tenantId }, data });
  /** A started video whose next look is due, begun `age` ago. */
  async function started(age = 0): Promise<string> {
    const { mediaId } = (await kept.awaitVideo(mine, "task-1"))!;
    await due(mediaId);
    if (age) await set(mediaId, { createdAt: new Date(Date.now() - age) });
    return mediaId;
  }
  const due = (id: string) => set(id, { mime: `application/x-video-waiting;next=${Date.now() - 1000}` });
  const nextLook = async (id: string) => Math.round((Number((await row(id)).mime.split("next=")[1]) - Date.now()) / MINUTE);

  beforeAll(async () => {
    db = makeClient();
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("JWT_SECRET", randomUUID() + randomUUID());
    kept = await import("../kept-video");
    const { mediaRouter } = await import("../media.router");
    const { errorHandler } = await import("../../../middleware/error");
    const app = express();
    app.use("/api/v1/media", mediaRouter);
    app.use(errorHandler);
    await new Promise<void>(done => { server = app.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    mine = await seedTenant(db, "videos");
    theirs = await seedTenant(db, "videos-other");
    const other = await db.company.create({ data: { id: randomUUID(), tenantId: mine.tenantId, name: "Sister", slug: `sister-${randomUUID()}`, status: "ACTIVE" } });
    sister = { ...mine, companyId: other.id };
    member = await bearer(mine);
    const { encryptForTenant } = await import("../../../lib/encryption");
    await db.integration.create({ data: { companyId: mine.companyId, provider: "RUNWAY", status: "ACTIVE", credentials: encryptForTenant(JSON.stringify({ apiKey: KEY }), mine.tenantId) } });
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    server?.closeAllConnections();
    if (server) await new Promise<void>(done => server.close(() => done()));
    await dropTenants(db, [mine, theirs].filter(Boolean).map(s => s.tenantId));
    await db.$disconnect();
  });
  beforeEach(async () => {
    await db.mediaAsset.deleteMany({ where: { tenantId: { in: [mine.tenantId, theirs.tenantId] } } });
    asked = [];
    logged.length = 0;
    answer = () => Response.json({ id: "task-1", status: "SUCCEEDED", output: [ADDRESS] });
    download.mockReset().mockImplementation(async () => new Response(new Uint8Array(MP4)));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      asked.push({ url: String(url), method: init.method ?? "GET", headers: init.headers as Record<string, string> });
      return answer();
    }));
  });

  it("waits, is then fetched once into the same row, and is opened by the members of its company for 30 days, and by nobody else", async () => {
    const { mediaId } = (await kept.awaitVideo(mine, "task-1"))!;
    const early = await open(mediaId);
    expect([early.status, (await early.json() as { code?: string }).code]).toEqual([409, "MEDIA_NOT_READY"]);
    await kept.fetchFinishedVideos();
    expect(asked, "not due yet").toEqual([]);

    await due(mediaId);
    await set(mediaId, { expiresAt: new Date(Date.now() + DAY) });
    await kept.fetchFinishedVideos();
    expect(asked).toEqual([{ url: "https://api.dev.runwayml.com/v1/tasks/task-1", method: "GET", headers: { Authorization: `Bearer ${KEY}`, "X-Runway-Version": "2024-11-06" } }]);
    // the address is asked without the key, over https, without a redirect, up to a limit
    const [, address, init, options] = download.mock.calls[0]!;
    expect(address).toBe(ADDRESS);
    expect(Object.keys(init)).toEqual(["signal"]);
    expect(options).toEqual({ requireHttps: true, maxRedirects: 0, maxResponseBytes: 16 * 1024 * 1024, tenantEgress: { purpose: "integration" } });

    const res = await open(mediaId);
    expect([res.status, res.headers.get("content-type"), res.headers.get("cache-control"), res.headers.get("x-content-type-options")]).toEqual([200, "video/mp4", "private, no-store", "nosniff"]);
    expect(Buffer.from(await res.arrayBuffer()).equals(MP4)).toBe(true);
    const saved = await row(mediaId);
    expect(saved).toMatchObject({ sizeBytes: MP4.length, mime: "video/mp4", companyId: mine.companyId });
    expect(Math.abs(saved.expiresAt.getTime() - Date.now() - 30 * DAY)).toBeLessThan(5 * MINUTE);
    for (const [who, seed] of [["a member of another workspace", theirs], ["a member of a sister company", sister]] as const) {
      expect((await open(mediaId, await bearer(seed))).status, who).toBe(404);
    }
    await kept.fetchFinishedVideos();
    expect(asked).toHaveLength(1);
    expect(download).toHaveBeenCalledOnce();
  });

  it("two servers at the same moment fetch it once", async () => {
    const id = await started();
    // All three have read the row as due before the first can claim it: the row is held that long.
    let passes: Promise<void>[] = [];
    await db.$transaction(async tx => {
      await tx.mediaAsset.update({ where: { id }, data: { sizeBytes: 1 } });
      passes = [kept.fetchFinishedVideos(), kept.fetchFinishedVideos(), kept.fetchFinishedVideos()];
      await new Promise(done => setTimeout(done, 500));
    });
    await Promise.all(passes);
    expect(asked).toHaveLength(1);
    expect(download).toHaveBeenCalledOnce();
    expect((await row(id)).mime).toBe("video/mp4");
  });

  it("a server that stopped in the middle holds it for five minutes, not for ever, and one that comes back late changes nothing", async () => {
    const id = await started();
    let arrive!: (r: Response) => void;
    download.mockImplementationOnce(() => new Promise<Response>(done => { arrive = done; }));
    const late = kept.fetchFinishedVideos();
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(await nextLook(id)).toBe(5);
    await due(id); // the five minutes are over
    await kept.fetchFinishedVideos();
    expect((await row(id)).mime).toBe("video/mp4");
    arrive(new Response(new Uint8Array(Buffer.concat([MP4, Buffer.from("another one")]))));
    await late;
    expect((await row(id)).sizeBytes).toBe(MP4.length);
  });

  it("looks every minute for an hour, then every quarter of an hour, and gives up after a day", async () => {
    for (const status of ["PENDING", "THROTTLED", "RUNNING", "SOMETHING_NEW"]) {
      answer = () => Response.json({ id: "task-1", status });
      const id = await started(10 * MINUTE);
      await kept.fetchFinishedVideos();
      expect(await nextLook(id), status).toBe(1);
      expect((await open(id)).status, status).toBe(409);
    }
    const older = await started(2 * 60 * MINUTE);
    await kept.fetchFinishedVideos();
    expect(await nextLook(older)).toBe(15);
    const lost = await started(DAY + MINUTE);
    await kept.fetchFinishedVideos();
    const gone = await open(lost);
    expect([gone.status, (await gone.json() as { code?: string }).code]).toEqual([410, "MEDIA_FAILED"]);
    expect(download).not.toHaveBeenCalled();
  });

  it("an answer that may be another one the next time is asked again; one that will not change ends it", async () => {
    const { SsrfResponseTooLargeError } = await import("../../../lib/ssrf");
    const ok = () => Response.json({ status: "SUCCEEDED", output: [ADDRESS] });
    const http = (status: number) => () => new Response("{}", { status });
    const again: Array<[string, () => Response | Promise<Response>, (() => Promise<Response>)?]> = [
      ["busy", http(429)], ["server error", http(503)], ["key refused", http(401)], ["no JSON", () => new Response("<html>")],
      ["timeout", () => Promise.reject(new DOMException("late", "TimeoutError"))],
      ["address over", ok, async () => new Response("", { status: 403 })], ["no connection", ok, async () => { throw new Error("connect ECONNREFUSED " + ADDRESS); }],
    ];
    const ends: typeof again = [
      ["failed", () => Response.json({ status: "FAILED", failure: "made-up reason" })], ["cancelled", () => Response.json({ status: "CANCELLED" })], ["deleted", http(404)],
      ["no address", () => Response.json({ status: "SUCCEEDED", output: [] })], ["too large", ok, async () => { throw new SsrfResponseTooLargeError(); }],
      ["no video", ok, async () => new Response("<html>a page</html>")],
    ];
    for (const [list, status] of [[again, 409], [ends, 410]] as const) for (const [what, reply, file] of list) {
      answer = reply;
      if (file) download.mockImplementationOnce(file);
      const id = await started();
      await kept.fetchFinishedVideos();
      expect((await open(id)).status, what).toBe(status);
      asked = [];
      await kept.fetchFinishedVideos();
      expect(asked, what).toEqual([]);
      if (status === 409) {
        answer = ok;
        await due(id);
        await kept.fetchFinishedVideos();
        expect((await open(id)).status, what).toBe(200);
      }
      await db.mediaAsset.deleteMany({ where: { id, tenantId: mine.tenantId } });
    }
    // the log says that it failed, without the address or the key
    expect(logged.length).toBeGreaterThan(5);
    expect(JSON.stringify(logged)).toContain("videos.example.invalid: Error");
    expect(JSON.stringify(logged)).not.toMatch(/_jwt|fake-runway-key|made-up reason/);
  });

  it("one that is larger than can be kept says so, to the members of its company, and is not asked for again", async () => {
    const { SsrfResponseTooLargeError } = await import("../../../lib/ssrf");
    download.mockImplementation(async () => { throw new SsrfResponseTooLargeError(); });
    const id = await started();
    await kept.fetchFinishedVideos();
    // nothing is left in the row that could be handed out, also by a server that knows no such mark
    const { bytes, sizeBytes } = await row(id);
    expect([bytes.length, sizeBytes]).toEqual([0, 0]);
    const res = await open(id);
    expect([res.status, await res.json()]).toEqual([410, { error: expect.stringContaining("was made"), code: "MEDIA_FAILED", details: { reason: "TOO_LARGE" } }]);
    expect((await open(id, await bearer(sister))).status).toBe(404);
    await kept.fetchFinishedVideos();
    expect(download).toHaveBeenCalledOnce();
    // one that failed gives no such reason
    answer = () => Response.json({ status: "FAILED" });
    const failed = await started();
    await kept.fetchFinishedVideos();
    expect(await (await open(failed)).json()).toEqual({ error: expect.stringContaining("could not be made"), code: "MEDIA_FAILED" });
  });

  it("an address inside our own network is never asked", async () => {
    type Real = typeof import("../../../lib/ssrf");
    const refused: string[] = [];
    download.mockImplementation((actual: Real, ...a: Parameters<Real["safeExternalFetch"]>) => actual.safeExternalFetch(...a).catch(err => { refused.push(String(err)); throw err; }));
    for (const output of ["https://127.0.0.1/x.mp4", "https://169.254.169.254/latest", "https://10.0.0.8/x.mp4", "http://videos.example.com/x.mp4", "file:///etc/hosts"]) {
      answer = () => Response.json({ status: "SUCCEEDED", output: [output] });
      const id = await started();
      await kept.fetchFinishedVideos();
      expect((await open(id)).status, output).toBe(409);
    }
    expect(refused).toHaveLength(5);
    expect(refused.join("\n")).not.toMatch(/ECONN|ENOTFOUND/);
  });

  it("without the company's key nothing is asked, a sister's key is not used, and one video in trouble does not hold up the next", async () => {
    const without = (await kept.awaitVideo(sister, "task-2"))!.mediaId;
    await set(without, { mime: `application/x-video-waiting;next=${Date.now() - 5000}` });
    const fine = await started();
    await kept.fetchFinishedVideos();
    expect(asked.map(a => a.url)).toEqual(["https://api.dev.runwayml.com/v1/tasks/task-1"]);
    expect((await row(without)).mime).toMatch(/^application\/x-video-waiting/);
    expect((await row(fine)).mime).toBe("video/mp4");
  });

  it("one that cannot be written does not hold up the next, and is tried again", async () => {
    const stuck = await started();
    await set(stuck, { mime: `application/x-video-waiting;next=${Date.now() - 5000}` });
    const fine = await started();
    const fn = `media_no_write_${randomUUID().replaceAll("-", "")}`;
    await changeSchema(db, `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no write'; END $$`,
      `CREATE TRIGGER ${fn} BEFORE UPDATE ON media_assets FOR EACH ROW WHEN (OLD.id = '${stuck}') EXECUTE FUNCTION ${fn}()`);
    try {
      await kept.fetchFinishedVideos();
      expect((await row(fine)).mime).toBe("video/mp4");
      expect((await row(stuck)).mime).toMatch(/^application\/x-video-waiting/);
    } finally {
      await changeSchema(db, `DROP FUNCTION ${fn}() CASCADE`);
    }
    await kept.fetchFinishedVideos();
    expect((await row(stuck)).mime).toBe("video/mp4");
  });

  it("waits only for a task with a plain id, and only for a company of the workspace", async () => {
    for (const id of ["", "../v1/keys", "a?b", "a b", "x".repeat(101)]) expect(await kept.awaitVideo(mine, id), id).toBeNull();
    expect(await kept.awaitVideo({ tenantId: mine.tenantId, companyId: theirs.companyId }, "task-1")).toBeNull();
    expect(await db.mediaAsset.count({ where: { tenantId: { in: [mine.tenantId, theirs.tenantId] } } })).toBe(0);
  });
});
