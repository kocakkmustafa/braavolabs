/**
 * Every route that asks a model, starts a run or places a call (generationRoutes) either takes a request id
 * (middleware/paid-once.ts) or says here why a request that arrives again is not paid again. A new route has to choose.
 */
import type { Router } from "express";
import { describe, expect, it } from "vitest";
import { generationRoutes } from "../../modules/media/generation-caller";

const WITHOUT: Record<string, string> = {
  "/jobs/start": "has its own key per press (idempotencyKey)",
  "/pipelines/:id/paired-review": "the reviewed step is unique in the database",
  "/runs/:id/handoff": "changes a run in one state only; the second request finds another state",
  "/runs/:id/resume": "changes a run in one state only",
  "/runs/:id/retry": "changes a run in one state only",
  "/runs/:id/continue": "changes a run in one state only",
  "/runs/steps/:id/rerun": "changes a run in one state only",
  "/runs/:id/steer": "a message to a run that already works, starts none",
  "/runs/:id/chat": "a message to a run that already works, starts none",
  "/runs/:id/chat/:messageId": "changes a message",
  "/jobs/plan": "at most one short classification of 128 tokens, no result to lose",
  "/jobs/goal-verification": "reads a recorded review",
  "/memory/consolidate": "one at a time under a lock; what is consolidated is not done again",
  "/settings/ai-config/test": "a test of a key, a few tokens",
  "/onboarding/validate-key": "a test of a key, a few tokens",
  "/onboarding/forge/validate": "a test of a key, a few tokens",
};
// "makes something that starts runs by itself": set up once, paid by the runs.
const SETS_UP = new Set(["/pipelines", "/pipelines/code-jobs", "/pipelines/:id", "/pipelines/:id/revisions/restore", "/pipelines/:id/schedule/resume",
  "/companies/:id/resume", "/companies/build/:sessionId/confirm", "/onboarding/hero-company", "/ab-tests/:id/start", "/automation-imports",
  "/webhooks/templates/:id/install", "/webhooks/pipelines/:pipelineId/trigger", "/webhooks/pipelines/:pipelineId/senders", "/external-connections/:id/control"]);

type Layer = { route?: { path: string | string[]; methods: Record<string, boolean>; stack: { name: string }[] } };
const gated = (router: Router, path: string) => (router as unknown as { stack: Layer[] }).stack
  .filter(l => l.route?.methods.post && [l.route.path].flat().includes(path)).map(l => l.route!.stack.map(s => s.name));

describe("a request id on every paid route", () => {
  it("each route takes it before its hourly limit, or has a reason not to", async () => {
    const routers: Record<string, Router> = {
      "/research": (await import("../../modules/research/research.router")).researchRouter,
      "/runs": (await import("../../modules/run/router")).runRouter,
      "/companies": (await import("../../modules/company/router")).companyRouter,
      "/pipelines": (await import("../../modules/pipeline/router")).pipelineRouter,
      "/bench/evaluations": (await import("../../modules/bench/tenant-evaluation.router")).tenantEvaluationRouter,
      "/voice": (await import("../../modules/voice/voice.router")).voiceRouter,
      "/media": (await import("../../modules/media/media.router")).mediaRouter,
    };
    const paid = [...generationRoutes.map(([, path]) => path), "/media/generate"].filter(path => !SETS_UP.has(path) && !(path in WITHOUT));
    expect(paid).toHaveLength(16);
    for (const path of paid) {
      const mount = Object.keys(routers).find(m => path === m || path.startsWith(m + "/"));
      expect(mount, path).toBeDefined();
      const found = gated(routers[mount!]!, path.slice(mount!.length) || "/");
      expect(found, path).toHaveLength(1);
      const at = found[0]!.indexOf("paidOnceGate");
      expect(at, path).toBe(path === "/media/generate" ? 1 : 0);
    }
  });

  it("no reason is kept for a route that is gone", () => {
    const known = new Set(generationRoutes.map(([, path]) => path));
    expect([...Object.keys(WITHOUT), ...SETS_UP].filter(path => !known.has(path))).toEqual([]);
  });
});
