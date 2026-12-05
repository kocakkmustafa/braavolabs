import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { APPLE_NOTIFY_BODY_LIMIT, APPLE_NOTIFY_PATH, appleNotifyBodyParser } from "../limits";

// BRA-301 (A5): the notify endpoint is public. The global 1 MB JSON parser would let anybody make us read and
// parse 1 MB per request before any check; Apple's real signedPayload is a few KB. The route gets its own, much
// smaller parser, mounted BEFORE the global one (index.ts), which then skips the already parsed body.
describe("Apple notify body limit (BRA-301)", () => {
  let server: http.Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(APPLE_NOTIFY_PATH, appleNotifyBodyParser());
    app.use(express.json({ limit: "1mb" })); // the global parser, as in index.ts
    app.post(APPLE_NOTIFY_PATH, (req, res) => res.status(200).json({ ok: true, size: JSON.stringify(req.body).length }));
    app.post("/other", (req, res) => res.status(200).json({ ok: true, size: JSON.stringify(req.body).length }));
    app.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(err.status ?? 500).json({ ok: false });
    });
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const post = (path: string, chars: number) =>
    fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ signedPayload: "a".repeat(chars) }) });

  it("a normal Apple-sized body (a few KB) passes", async () => {
    expect((await post(APPLE_NOTIFY_PATH, 8_000)).status).toBe(200);
  });

  it("a body above the route limit is refused with 413 (the 1 MB global limit is not what applies)", async () => {
    expect(APPLE_NOTIFY_BODY_LIMIT).toBe("64kb");
    expect((await post(APPLE_NOTIFY_PATH, 70_000)).status).toBe(413);
  });

  it("other routes keep the global limit (the same size passes there)", async () => {
    expect((await post("/other", 70_000)).status).toBe(200);
  });

  it("index.ts mounts the route parser BEFORE the global JSON parser (source order)", () => {
    const src = readFileSync(join(__dirname, "../../../../index.ts"), "utf8");
    const route = src.indexOf("appleNotifyBodyParser()");
    const global = src.indexOf('express.json({ limit: "1mb" })');
    expect(route).toBeGreaterThan(-1);
    expect(global).toBeGreaterThan(-1);
    expect(route).toBeLessThan(global);
  });
});
