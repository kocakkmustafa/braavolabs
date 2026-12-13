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

export interface HealthDeps {
  checkDatabase: () => Promise<unknown>;
  checkRedis: () => Promise<unknown>;
  /** Known server flags only; names + booleans, never raw env values. */
  flagState: () => Array<{ name: string; enabled: boolean }>;
  release: () => Record<string, unknown>;
}

function isTrusted(req: Request): boolean {
  const probeKey = process.env.HEALTH_PROBE_KEY;
  const presented = req.headers["x-health-probe-key"];
  return (
    !!probeKey &&
    typeof presented === "string" &&
    presented.length === probeKey.length &&
    crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(probeKey))
  );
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
  // Liveness (/health): unchanged contract. Per-dependency detail and flag
  // state are shown only to callers presenting the probe key.
  async function healthHandler(req: Request, res: Response) {
    const checks = await runChecks(deps);
    const healthy = Object.values(checks).every((v) => v === "ok");
    const trusted = isTrusted(req);
    res.status(healthy ? 200 : 503).json({
      status: healthy ? "ok" : "degraded",
      ...(trusted ? { checks, flags: flagsOnOff(deps) } : {}),
      timestamp: new Date().toISOString(),
      ...deps.release(),
    });
  }

  // Readiness (/ready): 503 when a dependency is down or the process is
  // shutting down so the proxy cuts traffic.
  async function readyHandler(req: Request, res: Response) {
    const checks = await runChecks(deps);
    const depsOk = Object.values(checks).every((v) => v === "ok");
    const closing = isShuttingDown();
    const ready = depsOk && !closing;
    const trusted = isTrusted(req);
    res.status(ready ? 200 : 503).json({
      status: ready ? "ok" : closing ? "shutting_down" : "degraded",
      ...(trusted ? { checks, flags: flagsOnOff(deps) } : {}),
      timestamp: new Date().toISOString(),
      ...deps.release(),
    });
  }

  return { healthHandler, readyHandler };
}
