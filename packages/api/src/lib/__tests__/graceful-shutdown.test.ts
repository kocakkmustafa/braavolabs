import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpCloser } from "../graceful-shutdown.js";

const servers: http.Server[] = [];

function startServer(handler: http.RequestListener): Promise<http.Server> {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    servers.push(s);
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}

function portOf(s: http.Server): number {
  return (s.address() as AddressInfo).port;
}

function requestArrived(s: http.Server): Promise<void> {
  return new Promise((resolve) => s.once("request", () => resolve()));
}

function get(port: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: "127.0.0.1", port, agent: false, path: "/" },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
  });
}

afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections?.();
    s.close();
  }
});

describe("createHttpCloser", () => {
  it("lets an in-flight request finish with 200 after close starts", async () => {
    const s = await startServer((_req, res) => {
      setTimeout(() => res.end("done"), 300);
    });
    const port = portOf(s);
    const arrived = requestArrived(s);
    const inflight = get(port);
    await arrived;
    const closed = createHttpCloser(s, { timeoutMs: 5000 })();
    const r = await inflight;
    expect(r).toEqual({ status: 200, body: "done" });
    await closed;
    expect(s.listening).toBe(false);
  });

  it("refuses new connections once close has started", async () => {
    const s = await startServer((_req, res) => {
      setTimeout(() => res.end("done"), 300);
    });
    const port = portOf(s);
    const arrived = requestArrived(s);
    const inflight = get(port);
    await arrived;
    const closed = createHttpCloser(s, { timeoutMs: 5000 })();
    await expect(get(port)).rejects.toMatchObject({ code: "ECONNREFUSED" });
    await inflight;
    await closed;
  });

  it("finishes even when a request never completes (timeout)", async () => {
    const s = await startServer(() => {
      /* never responds, like a long SSE stream */
    });
    const port = portOf(s);
    const arrived = requestArrived(s);
    const hung = get(port).catch(() => "reset");
    await arrived;
    const started = Date.now();
    await createHttpCloser(s, { timeoutMs: 200 })();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(s.listening).toBe(false);
    await hung;
  });

  it("does not close twice when called repeatedly", async () => {
    const s = await startServer((_req, res) => res.end("ok"));
    const closeSpy = vi.spyOn(s, "close");
    const close = createHttpCloser(s, { timeoutMs: 1000 });
    const a = close();
    const b = close();
    expect(a).toBe(b);
    await a;
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("resolves when the server is not listening", async () => {
    const s = http.createServer();
    await expect(
      createHttpCloser(s, { timeoutMs: 100 })(),
    ).resolves.toBeUndefined();
  });
});
