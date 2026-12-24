import crypto from "node:crypto";
import type { Request, Response } from "express";

// Module-level shutdown flag: set when SIGTERM arrives so /ready flips to 503
// and the proxy stops routing new traffic while in-flight work drains.
let shuttingDown = false;
export function markShuttingDown(): void {
  shuttingDown = true;
}
export function isShuttingDown(): boolean {
  return shuttingDown;
}
export function resetShuttingDownForTests(): void {
  shuttingDown = false;
}

/**
 * How long SIGTERM waits (after flipping /ready to 503) before closing the
 * HTTP server, so the proxy sees the 503 first. Default 3s, capped at 10s.
 */
export function readyDrainDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.READY_DRAIN_DELAY_MS);
  if (env.READY_DRAIN_DELAY_MS === undefined || env.READY_DRAIN_DELAY_MS === "") return 3000;
  if (!Number.isFinite(n) || n < 0) return 3000;
  return Math.min(Math.floor(n), 10_000);
}

export interface HealthDeps {
  checkDatabase: () => Promise<unknown>;
  checkRedis: () => Promise<unknown>;
  /** Known server flags only; names + booleans, never raw env values. */
  flagState: () => Array<{ name: string; enabled: boolean }>;
  release: () => Record<string, unknown>;
  /** Shown with the probe key only. It never changes the status: the site works without mail. */
  accountMail?: () => string;
}

function isTrusted(req: Request): boolean {
  const probeKey = process.env.HEALTH_PROBE_KEY;
  const presented = req.headers["x-health-probe-key"];
  if (!probeKey || typeof presented !== "string") return false;
  // Compare byte lengths: equal char counts can differ in bytes for non-ASCII
  // input, and timingSafeEqual throws on unequal buffer lengths.
  if (Buffer.byteLength(presented) !== Buffer.byteLength(probeKey)) return false;
  return crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(probeKey));
}

async function runChecks(deps: HealthDeps): Promise<Record<string, string>> {
  const checks: Record<string, string> = {};
  try {
    await deps.checkDatabase();
    checks.database = "ok";
  } catch {
    checks.database = "error";
  }
  try {
    await deps.checkRedis();
    checks.redis = "ok";
  } catch {
    checks.redis = "error";
  }
  return checks;
}

function flagsOnOff(deps: HealthDeps): Record<string, "on" | "off"> {
  const out: Record<string, "on" | "off"> = {};
  for (const f of deps.flagState()) out[f.name] = f.enabled ? "on" : "off";
  return out;
}

export function createHealthHandlers(deps: HealthDeps) {
  const trustedDetail = (checks: Record<string, string>) => ({
    checks, flags: flagsOnOff(deps), ...(deps.accountMail ? { accountMail: deps.accountMail() } : {}),
  });
  // Liveness (/health): unchanged contract. Per-dependency detail and flag
  // state are shown only to callers presenting the probe key.
  function fail(res: Response) {
    if (res.headersSent) return;
    res.set("Cache-Control", "no-store");
    res.status(503).json({ status: "error", timestamp: new Date().toISOString() });
  }

  async function healthHandler(req: Request, res: Response) {
    try {
      const checks = await runChecks(deps);
      const healthy = Object.values(checks).every((v) => v === "ok");
      const trusted = isTrusted(req);
      const detail = trusted ? trustedDetail(checks) : {};
      if (trusted) res.set("Cache-Control", "no-store");
      res.status(healthy ? 200 : 503).json({
        status: healthy ? "ok" : "degraded",
        ...detail,
        timestamp: new Date().toISOString(),
        ...deps.release(),
      });
    } catch {
      fail(res);
    }
  }

  // Readiness (/ready): 503 when a dependency is down or the process is
  // shutting down so the proxy cuts traffic.
  async function readyHandler(req: Request, res: Response) {
    try {
      // Skip probes during shutdown. SIGTERM can also arrive while the checks are pending.
      const checks = isShuttingDown() ? null : await runChecks(deps);
      if (checks === null || isShuttingDown()) {
        res.status(503).json({
          status: "shutting_down",
          timestamp: new Date().toISOString(),
        });
        return;
      }
      const ready = Object.values(checks).every((v) => v === "ok");
      const trusted = isTrusted(req);
      const detail = trusted ? trustedDetail(checks) : {};
      if (trusted) res.set("Cache-Control", "no-store");
      res.status(ready ? 200 : 503).json({
        status: ready ? "ok" : "degraded",
        ...detail,
        timestamp: new Date().toISOString(),
        ...deps.release(),
      });
    } catch {
      fail(res);
    }
  }

  return { healthHandler, readyHandler };
}
