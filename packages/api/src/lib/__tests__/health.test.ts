import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHealthHandlers,
  markShuttingDown,
  readyDrainDelayMs,
  resetShuttingDownForTests,
} from "../health.js";

const KEY = "probe-key-123";
let flagThrows = false;
let dbCalls = 0;
const flags = () => {
  if (flagThrows) throw new Error("boom");
  return [
    { name: "JOB_STATE_DUAL_WRITE", enabled: true },
    { name: "STEP_APPROVAL_GATE", enabled: false },
  ];
};

let dbOk = true;
const checkRedis = vi.fn<() => Promise<void>>();
let server: http.Server;
let port: number;
const savedKey = process.env.HEALTH_PROBE_KEY;

beforeEach(async () => {
  dbOk = true;
  checkRedis.mockReset().mockResolvedValue(undefined);
  flagThrows = false;
  dbCalls = 0;
  resetShuttingDownForTests();
  process.env.HEALTH_PROBE_KEY = KEY;
  process.env.SOME_SECRET_VALUE = "super-secret-xyz";
  const { healthHandler, readyHandler } = createHealthHandlers({
    checkDatabase: async () => {
      dbCalls++;
      if (!dbOk) throw new Error("db down");
    },
    checkRedis,
    flagState: flags,
    release: () => ({ version: "test" }),
    accountMail: () => "failing",
  });
  const app = express();
  app.get("/health", healthHandler);
  app.get("/ready", readyHandler);
  await new Promise<void>((r) => {
    server = app.listen(0, "127.0.0.1", () => r());
  });
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  if (savedKey === undefined) delete process.env.HEALTH_PROBE_KEY;
  else process.env.HEALTH_PROBE_KEY = savedKey;
  delete process.env.SOME_SECRET_VALUE;
});

async function call(path: string, headers: Record<string, string> = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) };
}

it.each(["/health", "/ready"])("%s names failing account mail to the probe key only and stays 200", async (path) => {
  const open = await call(path);
  expect(open.status).toBe(200);
  expect(open.text).not.toContain("accountMail");
  const trusted = await call(path, { "x-health-probe-key": KEY });
  expect(trusted.status).toBe(200);
  expect(trusted.json).toMatchObject({ status: "ok", accountMail: "failing" });
  expect(trusted.json.checks).not.toHaveProperty("accountMail");
});

describe("/ready", () => {
  it("returns 200 when db and redis are ready", async () => {
    const r = await call("/ready");
    expect(r.status).toBe(200);
    expect(r.json.status).toBe("ok");
  });

  it("does not leak detail without a key", async () => {
    const r = await call("/ready");
    expect(r.json.checks).toBeUndefined();
    expect(r.json.flags).toBeUndefined();
    expect(r.text).not.toContain("JOB_STATE_DUAL_WRITE");
  });

  it("does not leak detail with a wrong-length or wrong key", async () => {
    for (const k of ["short", "probe-key-124", `${KEY}x`]) {
      const r = await call("/ready", { "x-health-probe-key": k });
      expect(r.json.checks).toBeUndefined();
      expect(r.json.flags).toBeUndefined();
    }
  });

  it("returns on/off flags with the right key, with no raw values", async () => {
    const r = await call("/ready", { "x-health-probe-key": KEY });
    expect(r.status).toBe(200);
    expect(r.json.flags).toEqual({
      JOB_STATE_DUAL_WRITE: "on",
      STEP_APPROVAL_GATE: "off",
    });
    expect(r.json.checks).toEqual({ database: "ok", redis: "ok" });
    expect(r.text).not.toContain("super-secret-xyz");
    expect(r.text).not.toContain(KEY);
  });

  it("returns 503 on a database error", async () => {
    dbOk = false;
    const r = await call("/ready");
    expect(r.status).toBe(503);
  });

  it("returns 503 on a redis error", async () => {
    checkRedis.mockRejectedValueOnce(new Error("redis down"));
    const r = await call("/ready");
    expect(r.status).toBe(503);
  });

  it("returns 503 when shutdown starts while a successful Redis check is pending", async () => {
    checkRedis.mockImplementationOnce(async () => {
      // Let /ready reach its await before initiating shutdown.
      await Promise.resolve();
      markShuttingDown();
    });
    const r = await call("/ready", { "x-health-probe-key": KEY });
    expect(checkRedis).toHaveBeenCalledOnce();
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ status: "shutting_down", timestamp: expect.any(String) });
  });

  it("returns 503 once shutdown has started", async () => {
    markShuttingDown();
    const r = await call("/ready");
    expect(r.status).toBe(503);
    expect(r.json.status).toBe("shutting_down");
  });
});

function rawGet(
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; text: string; cacheControl?: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: "127.0.0.1", port, path, headers, timeout: 3000 },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            text,
            cacheControl: res.headers["cache-control"],
          }),
        );
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("request hung"));
    });
    req.on("error", reject);
  });
}

describe("hardening", () => {
  it("non-ASCII header with equal char count does not hang or leak", async () => {
    // 13 chars like KEY, but one is a 2-byte char when read as UTF-8.
    const odd = "probe-key-12é";
    expect(odd.length).toBe(KEY.length);
    for (const p of ["/ready", "/health"]) {
      const r = await rawGet(p, { "x-health-probe-key": odd });
      expect([200, 503]).toContain(r.status);
      expect(r.text).not.toContain("flags");
      expect(r.text).not.toContain("checks");
    }
  });

  it("returns 503 JSON when a handler throws", async () => {
    flagThrows = true;
    const r = await call("/ready", { "x-health-probe-key": KEY });
    expect(r.status).toBe(503);
    expect(r.json.status).toBe("error");
  });

  it("shutdown /ready does not touch db or redis", async () => {
    markShuttingDown();
    dbCalls = 0;
    const r = await call("/ready");
    expect(r.status).toBe(503);
    expect(dbCalls).toBe(0);
  });

  it("keyed responses are no-store", async () => {
    for (const p of ["/ready", "/health"]) {
      const r = await rawGet(p, { "x-health-probe-key": KEY });
      expect(r.cacheControl).toBe("no-store");
    }
  });
});

describe("readyDrainDelayMs", () => {
  it("defaults to 3s, parses values, caps at 10s, rejects junk", () => {
    expect(readyDrainDelayMs({})).toBe(3000);
    expect(readyDrainDelayMs({ READY_DRAIN_DELAY_MS: "500" })).toBe(500);
    expect(readyDrainDelayMs({ READY_DRAIN_DELAY_MS: "0" })).toBe(0);
    expect(readyDrainDelayMs({ READY_DRAIN_DELAY_MS: "999999" })).toBe(10000);
    expect(readyDrainDelayMs({ READY_DRAIN_DELAY_MS: "-5" })).toBe(3000);
    expect(readyDrainDelayMs({ READY_DRAIN_DELAY_MS: "abc" })).toBe(3000);
  });
});

describe("/health", () => {
  it("stays 200 during shutdown (liveness is unchanged)", async () => {
    markShuttingDown();
    const r = await call("/health");
    expect(r.status).toBe(200);
  });

  it("includes flags only with the right key", async () => {
    const anon = await call("/health");
    expect(anon.json.flags).toBeUndefined();
    const keyed = await call("/health", { "x-health-probe-key": KEY });
    expect(keyed.json.flags).toEqual({
      JOB_STATE_DUAL_WRITE: "on",
      STEP_APPROVAL_GATE: "off",
    });
  });
});
