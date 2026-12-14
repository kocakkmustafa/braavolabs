import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { createClientErrorMetrics } from "../clientErrorMetrics";

type Call = [number, Record<string, string>];

function makeCounter(throwOnAdd = false) {
  const calls: Call[] = [];
  return {
    calls,
    counter: {
      add: (v: number, attrs: Record<string, string>) => {
        if (throwOnAdd) throw new Error("boom");
        calls.push([v, attrs]);
      },
    },
  };
}

let server: Server | undefined;

async function start(app: express.Express): Promise<string> {
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

function buildApp(counter: ReturnType<typeof makeCounter>["counter"]) {
  const app = express();
  app.use(createClientErrorMetrics(counter));
  app.use((req, res, next) => {
    if (req.path === "/api/v1/blocked") return res.status(429).json({ e: 1 });
    next();
  });
  const things = express.Router();
  things.get("/:id", (req, res) => {
    if (req.params.id === "ok") return res.json({ ok: true });
    if (req.params.id === "boom") return res.status(500).json({ e: 1 });
    return res.status(404).json({ e: 1 });
  });
  const api = express.Router();
  api.use("/things", things);
  app.use("/api/v1", api);
  return app;
}

describe("clientErrorMetrics", () => {
  it("(a) nested router 404 uses the route template, not the real id", async () => {
    const { counter, calls } = makeCounter();
    const base = await start(buildApp(counter));
    const res = await fetch(`${base}/api/v1/things/abc-123-secret`);
    expect(res.status).toBe(404);
    expect(calls).toEqual([[1, { status: "404", route: "/api/v1/things/:id" }]]);
    expect(JSON.stringify(calls)).not.toContain("abc-123-secret");
  });

  it("(b) unknown path 404 -> unmatched", async () => {
    const { counter, calls } = makeCounter();
    const base = await start(buildApp(counter));
    await fetch(`${base}/nope/xyz`);
    expect(calls).toEqual([[1, { status: "404", route: "unmatched" }]]);
  });

  it("(c) 200 and 500 are not counted", async () => {
    const { counter, calls } = makeCounter();
    const base = await start(buildApp(counter));
    expect((await fetch(`${base}/api/v1/things/ok`)).status).toBe(200);
    expect((await fetch(`${base}/api/v1/things/boom`)).status).toBe(500);
    expect(calls).toEqual([]);
  });

  it("(d) pre-route middleware rejection is counted as unmatched", async () => {
    const { counter, calls } = makeCounter();
    const base = await start(buildApp(counter));
    expect((await fetch(`${base}/api/v1/blocked`)).status).toBe(429);
    expect(calls).toEqual([[1, { status: "429", route: "unmatched" }]]);
  });

  it("(e) query string does not leak into labels", async () => {
    const { counter, calls } = makeCounter();
    const base = await start(buildApp(counter));
    await fetch(`${base}/api/v1/things/zzz?token=supersecret&x=1`);
    expect(calls).toEqual([[1, { status: "404", route: "/api/v1/things/:id" }]]);
    expect(JSON.stringify(calls)).not.toContain("supersecret");
  });

  it("(f) a throwing counter does not alter the response", async () => {
    const { counter } = makeCounter(true);
    const spy = vi.spyOn(counter, "add");
    const base = await start(buildApp(counter));
    const res = await fetch(`${base}/api/v1/things/abc`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ e: 1 });
    expect(spy).toHaveBeenCalled();
  });
});
