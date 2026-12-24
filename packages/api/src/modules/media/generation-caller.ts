import { Router, type NextFunction, type Request, type Response } from "express";
import { env } from "../../config/env";
import { webOrigins } from "../../lib/cors";
import { prisma } from "../../lib/db";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { callerHeader, verifyCaller } from "./caller-identity";

// EK1-06: every route that makes a model answer, starts or steers a run, turns
// on something that starts runs by itself, or places a call. A new route of
// that kind belongs in this list. Design: caller-identity.md, "Other routes".
// Not here: /media/generate (own switch and grants), the routes of the executor
// contract (signed themselves), decisions on approvals (a waiting run goes on
// after an approval, but saying no must never depend on a proof), a job confirmed
// from a chat (/telegram/v1/confirm asks for the live session of the paired phone)
// and commands to a session on a computer (/relay: they also carry the stop).
export const generationRoutes: ReadonlyArray<readonly ["post" | "patch" | "put", string]> = [
  // asks a model
  ["post", "/research"],
  ["post", "/research/compare"],
  ["post", "/research/compare/selected"],
  ["post", "/research/cascade"],
  ["post", "/research/cascade/selected"],
  ["post", "/runs/:id/explain"],
  ["post", "/runs/:id/handoff"],
  ["post", "/companies/build"],
  ["post", "/companies/build/:sessionId/answer"],
  ["post", "/companies/:id/agents/compose/draft"],
  ["post", "/companies/:companyId/agents/:agentId/nl-edit"],
  ["post", "/pipelines/from-natural-language"],
  ["post", "/jobs/plan"],
  ["post", "/jobs/goal-verification"],
  ["post", "/memory/consolidate"],
  ["post", "/settings/ai-config/test"],
  ["post", "/bench/evaluations"],
  ["post", "/bench/run"],
  ["post", "/onboarding/validate-key"],
  ["post", "/onboarding/forge/validate"],
  // starts, continues or steers a run
  ["post", "/pipelines/:id/run"],
  ["post", "/pipelines/:id/run-on-computer"],
  ["post", "/pipelines/:id/paired-review"],
  ["post", "/jobs/start"],
  ["post", "/runs/:id/resume"],
  ["post", "/runs/:id/retry"],
  ["post", "/runs/:id/continue"],
  ["post", "/runs/steps/:id/rerun"],
  ["post", "/runs/:id/steer"],
  ["post", "/runs/:id/chat"],
  ["patch", "/runs/:id/chat/:messageId"],
  // makes something that starts runs by itself
  ["post", "/pipelines"],
  ["post", "/pipelines/code-jobs"],
  ["patch", "/pipelines/:id"],
  ["post", "/pipelines/:id/revisions/restore"],
  ["post", "/pipelines/:id/schedule/resume"],
  ["post", "/companies/:id/resume"],
  ["post", "/companies/build/:sessionId/confirm"],
  ["post", "/onboarding/hero-company"],
  ["patch", "/ab-tests/:id/start"],
  ["post", "/automation-imports"],
  ["post", "/webhooks/templates/:id/install"],
  ["put", "/webhooks/pipelines/:pipelineId/trigger"],
  ["post", "/webhooks/pipelines/:pipelineId/senders"],
  ["post", "/external-connections/:id/control"],
  // calls somebody
  ["post", "/voice/agents/:id/dial"],
];

export const generationCallerEnabled = () => process.env.GENERATION_CALLER_IDENTITY === "true";

// A browser always sends Origin with these methods. It holds no installation
// key, so it keeps the access of its login. This is a statement about our own
// apps, not a defence against somebody who imitates a browser with a stolen token.
const fromBrowser = (req: Request) =>
  typeof req.headers.origin === "string" &&
  webOrigins(env.NODE_ENV, env.APP_URL, process.env.ALLOWED_ORIGINS).includes(req.headers.origin);

// Only an owner or admin can enroll an app. Asking others for a proof they can
// never have would shut them out of our apps; this also holds for somebody who was an
// admin when the app was enrolled and still sends its proof. The role is the one in the database.
const mayEnroll = (req: Request) => req.auth?.role === "OWNER" || req.auth?.role === "ADMIN";

async function check(req: Request, _res: Response, next: NextFunction) {
  try {
    if (!mayEnroll(req) || (req.headers[callerHeader] === undefined && fromBrowser(req))) return next();
    // The exact address as it was sent, below /api/v1: a proof for one run opens no other.
    const operation = req.method + " " + req.url;
    const caller = await verifyCaller(req, operation).catch(() => null); // never say which check failed
    if (!caller) {
      // Without a verified address no app can be enrolled, so "connect this app" would lead nowhere.
      const { userId, tenantId } = req.auth!;
      const unverified = await prisma.user.findFirst({ where: { id: userId, tenantId, emailVerifiedAt: null }, select: { id: true } });
      if (unverified) throw new AppError(403, "Verify your e-mail address first", undefined, "EMAIL_VERIFICATION_REQUIRED");
      throw new AppError(403, "Caller identity required", undefined, "CALLER_IDENTITY_REQUIRED");
    }
    await prisma.activityLog.create({ select: { id: true }, data: {
      tenantId: caller.tenantId, actor: caller.userId, action: "caller.verified",
      resource: "caller", resourceId: caller.applicationId,
      details: { operation: req.method + " " + req.route.path, requestId: caller.claim.requestId },
    } });
    next();
  } catch (err) { next(err); }
}

// Mounted before all routers. An Express router matches here exactly as the
// real one does (letter case, trailing slash). One spelling differs: a router
// mounted at a prefix swallows a doubled slash after it, a whole path does not
// match it. No app of ours sends one, so it is refused. Switched off the gate
// matches nothing.
export function generationCallerGate() {
  const r = Router();
  r.use((_req, _res, next) => next(generationCallerEnabled() ? undefined : "router"));
  r.use((req, _res, next) => next(req.path.includes("//") ? new AppError(404, "Not found") : undefined));
  for (const [method, path] of generationRoutes) r[method](path, authMiddleware, check);
  return r;
}
