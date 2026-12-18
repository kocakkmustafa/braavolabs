import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request, type Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initTelemetry, shutdownTelemetry } from "../../lib/telemetry";
import { metrics } from "../../lib/otel-imports";
import { createReadLatencyMetrics } from "../readLatency";

let server: Server | undefined;
afterEach(async () => {
  const s = server;
  server = undefined;
  if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
});

async function start(middleware: express.RequestHandler) {
  const app = express();
  const router = express.Router();
  router.get(["/health", "/ready"], (_req, res) => res.json({ ok: true }));
  router.use(middleware);
  router.get("/runs/:id", (_req, res) => res.json({ ok: true }));
  router.get("/files/:id", (_req, res) => res.type("text").send("file"));
  router.post("/pipelines/:id/run", (_req, res) => res.json({ ok: true }));
  router.get("/empty", (_req, res) => res.type("text").send(""));
  router.get("/stream", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.end("data: done\n\n");
  });
  router.get("/status/:code", (req, res) => res.status(Number(req.params.code)).json({}));
  app.use("/api/v1", router);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

describe("read latency", () => {
  it("installs the histogram after SDK startup and both probes, before data routes", () => {
    const source = readFileSync(new URL("../../index.ts", import.meta.url), "utf8");
    const mount = source.indexOf("if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) api.use(createReadLatencyMetrics())");
    for (const step of ["initTelemetry()", 'api.get("/health"', 'api.get("/ready"']) {
      expect(source.indexOf(step)).toBeGreaterThanOrEqual(0);
      expect(source.indexOf(step)).toBeLessThan(mount);
    }
    expect(mount).toBeLessThan(source.indexOf('api.use("/public/unsubscribe"'));
  });

  it("uses the provider installed after import and keeps one anonymous ms series with a 500 ms boundary", async () => {
    const reader = new metrics.PeriodicExportingMetricReader({
      exporter: new metrics.InMemoryMetricExporter(metrics.AggregationTemporality.CUMULATIVE),
    });
    const provider = new metrics.MeterProvider({ readers: [reader] });
    const meter = provider.getMeter("test");
    const getMeter = vi.spyOn(metrics.MeterProvider.prototype, "getMeter").mockReturnValue(meter);
    vi.stubEnv("OTEL_SDK_DISABLED", "false");
    vi.stubEnv("TELEMETRY_OPT_IN", "true");
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1");
    try {
      initTelemetry();
      const times = [1, 500, 501, 1001, 1002, 1503];
      const base = await start(createReadLatencyMetrics(undefined, () => times.shift()!));
      for (const path of ["/runs/a?token=private", "/runs/b", "/files/c"]) {
        expect((await fetch(base + path)).status).toBe(200);
      }
      const { resourceMetrics } = await reader.collect();
      const metric = resourceMetrics.scopeMetrics.flatMap((s) => s.metrics)
        .find((m) => m.descriptor.name === "aicos.http.read.duration_ms");
      expect(metric?.descriptor.unit).toBe("ms");
      if (metric?.dataPointType !== metrics.DataPointType.HISTOGRAM) throw Error("missing histogram");
      expect(metric.dataPoints).toHaveLength(1);
      const [point] = metric.dataPoints;
      expect(point.attributes).toEqual({});
      expect(point.value).toMatchObject({ count: 3, sum: 1500 });
      const { boundaries, counts } = point.value.buckets;
      const limit = boundaries.indexOf(500);
      expect(limit).toBeGreaterThanOrEqual(0);
      expect(counts.slice(0, limit + 1).reduce((a, b) => a + b, 0)).toBe(2);
    } finally {
      getMeter.mockRestore();
      vi.unstubAllEnvs();
      await shutdownTelemetry();
      await provider.shutdown();
    }
  });

  it("excludes probes, other methods, streams, empty statuses, redirects and errors", async () => {
    const record = vi.fn();
    const base = await start(createReadLatencyMetrics({ record }));
    for (const path of ["/health", "/ready", "/empty", "/stream", "/status/204", "/status/205",
      "/status/302", "/status/403", "/status/503", "/missing"]) {
      await fetch(base + path);
    }
    await fetch(base + "/runs/a", { method: "HEAD" });
    await fetch(base + "/pipelines/a/run", { method: "POST" });
    expect(record).not.toHaveBeenCalled();
  });

  it("ignores premature close and never lets a recording failure affect the response", async () => {
    const record = vi.fn(() => { throw Error("metrics unavailable"); });
    const middleware = createReadLatencyMetrics({ record });
    const res = new EventEmitter() as Response;
    middleware({ method: "GET" } as Request, res, vi.fn());
    res.emit("close");
    expect(record).not.toHaveBeenCalled();
    const base = await start(middleware);
    expect(await (await fetch(base + "/runs/a")).json()).toEqual({ ok: true });
    expect(record).toHaveBeenCalledOnce();
  });
});
