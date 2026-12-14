import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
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
  const s = await new Promise<Server>((resolve) => {
    const created = app.listen(0, "127.0.0.1", () => resolve(created));
  });
  server = s;
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

afterEach(async () => {
  const s = server;
  server = undefined;
  if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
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

  it("(f) a throwing counter does not alter the response and raises no uncaught error", async () => {
    const { counter } = makeCounter(true);
    const spy = vi.spyOn(counter, "add");
    const uncaught = vi.fn();
    const prior = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    process.on("uncaughtException", uncaught);
    try {
      const base = await start(buildApp(counter));
      const res = await fetch(`${base}/api/v1/things/abc`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ e: 1 });
      await new Promise((r) => setTimeout(r, 50));
      expect(spy).toHaveBeenCalled();
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.removeListener("uncaughtException", uncaught);
      for (const l of prior) process.on("uncaughtException", l);
    }
  });

  describe("errors reaching an app-level error handler", () => {
    function buildErrApp(counter: ReturnType<typeof makeCounter>["counter"]) {
      const app = express();
      app.use(createClientErrorMetrics(counter));
      const mk = (viaNext: boolean) => {
        const r = express.Router({ mergeParams: true });
        r.get("/:id", (_req, _res, next) => {
          const err = Object.assign(new Error("nope"), { status: 404 });
          if (viaNext) return next(err);
          throw err;
        });
        return r;
      };
      const api = express.Router();
      api.use("/things", mk(false));
      api.use("/others", mk(true));
      const scoped = express.Router({ mergeParams: true });
      scoped.use("/things", mk(false));
      api.use("/companies/:companyId", scoped);
      app.use("/api/v1", api);
      app.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(err.status ?? 500).json({ e: 1 });
      });
      return app;
    }

    it("(g) throw / next(err) keep the full template and routers do not mix", async () => {
      const { counter, calls } = makeCounter();
      const base = await start(buildErrApp(counter));
      expect((await fetch(`${base}/api/v1/things/aaa`)).status).toBe(404);
      expect((await fetch(`${base}/api/v1/others/bbb`)).status).toBe(404);
      expect(calls.map((c) => c[1])).toEqual([
        { status: "404", route: "/api/v1/things/:id" },
        { status: "404", route: "/api/v1/others/:id" },
      ]);
    });

    it("(h) parameterised prefix (mergeParams) puts no value in the label", async () => {
      const { counter, calls } = makeCounter();
      const base = await start(buildErrApp(counter));
      await fetch(`${base}/api/v1/companies/acme-corp-77/things/zzz-42`);
      expect(calls.map((c) => c[1])).toEqual([{ status: "404", route: "/api/v1/companies/:companyId/things/:id" }]);
      expect(JSON.stringify(calls)).not.toMatch(/acme-corp-77|zzz-42/);
    });

    function buildPrefixApp(counter: ReturnType<typeof makeCounter>["counter"], opts: { merge: boolean; sameName: boolean }) {
      const app = express();
      app.use(createClientErrorMetrics(counter));
      const r = express.Router({ mergeParams: opts.merge });
      r.get(opts.sameName ? "/:tenant" : "/:id", (_req, _res, next) => next(Object.assign(new Error("nope"), { status: 404 })));
      const api = express.Router();
      api.use("/x/:tenant", r);
      app.use("/api/v1", api);
      app.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(err.status ?? 500).json({ e: 1 });
      });
      return app;
    }

    it("(i) parameterised mount WITHOUT mergeParams: no value in the label", async () => {
      const { counter, calls } = makeCounter();
      const base = await start(buildPrefixApp(counter, { merge: false, sameName: false }));
      await fetch(`${base}/api/v1/x/SECRETTENANT/abc`);
      expect(calls.map((c) => c[1])).toEqual([{ status: "404", route: "/api/v1/x/:tenant/:id" }]);
      expect(JSON.stringify(calls)).not.toContain("SECRETTENANT");
    });

    it("(ii) route param with the same name as the mount param: no value in the label", async () => {
      const { counter, calls } = makeCounter();
      const base = await start(buildPrefixApp(counter, { merge: true, sameName: true }));
      await fetch(`${base}/api/v1/x/SECRETTENANT/other`);
      expect(JSON.stringify(calls)).not.toContain("SECRETTENANT");
      expect(calls).toHaveLength(1);
    });
  });
});
