// Sentry + OpenTelemetry must be initialized before other imports — both
// patch the http/express modules at load time. Sentry first so unhandled
// errors during telemetry init are captured too.
import { createHttpCloser } from "./lib/graceful-shutdown.js";
// BRA-504 (runs before Sentry): bind the process-wide fetch to the egress rule source (pass-through unless EGRESS_RULES_ENFORCE=true).
import { installEgressGuard } from "./lib/egress-guard";
installEgressGuard();
import { initSentry, sentryRequestHandler, sentryErrorHandler, captureException } from "./lib/sentry";
initSentry();

import { initTelemetry, shutdownTelemetry } from "./lib/telemetry";
initTelemetry();

import express from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import pinoHttp from "pino-http";
import { httpLogRedact, httpLogSerializers } from "./lib/http-log-redact";
import { env } from "./config/env";
import { createCorsOptions } from "./lib/cors";
import { generationCallerGate } from "./modules/media/generation-caller";
import { logger } from "./lib/logger";
import { logSwitchOrder } from "./lib/switch-order";
import { prisma } from "./lib/db";
import { assertDatabaseIsReadable } from "./lib/rls-switches";
import { redis } from "./lib/redis";
import { getReleaseInfo } from "./lib/release-info";
import { errorHandler } from "./middleware/error";
import { securityHeaders } from "./middleware/security";
import { requestId } from "./middleware/requestId";
import { clientErrorMetrics } from "./middleware/clientErrorMetrics";
import { companyRouter } from "./modules/company/router";
import { deployHealthRouter } from "./modules/webhook/deploy-health-router"; // KOD-13
import { pipelineRouter } from "./modules/pipeline/router";
import { runRouter } from "./modules/run/router";
import { executorRouter } from "./modules/run/executor.router";
import { codingCompletionRouter } from "./modules/coding-completion/router";
import { jobsRouter } from "./modules/jobs/router";
import { telegramRouter } from "./modules/telegram/router"; // AJS-10
import { handoffRouter } from "./modules/run/handoff.router";
import { approvalRouter } from "./modules/approval/router";
import { sitePermissionRouter } from "./modules/approval/site-permission-router"; // ONY-06 c
import { approvalFrameRouter } from "./modules/agent/approval-frame-router"; // BIL-05
import { memoryRouter } from "./modules/memory/router";
import { knowledgeSelectionHttpRouter, startKnowledgeSelectionSweep } from "./modules/memory/knowledge-selection-host";
import { draftRouter } from "./modules/draft/router";
import { dashboardRouter } from "./modules/dashboard/router";
import { inboxRouter } from "./modules/inbox/router";
import { crmRouter } from "./modules/crm/router";
import { outreachRouter } from "./modules/outreach/router";
import { unsubscribeRouter } from "./modules/outreach/unsubscribe.router";
import { webhookRouter, webhookTemplateRouter } from "./modules/webhook/router";
import { billingRouter, stripeWebhookRouter } from "./modules/billing/router";
import { iapRouter } from "./modules/billing/iap/router";
import { appleNotifyBodyParser } from "./modules/billing/iap/limits";
import { automationImporterRouter } from "./modules/automation-importer/router";
import { externalRouter } from "./modules/external/router";
import { relayRouter } from "./modules/relay/router";
import { sessionHoldRouter } from "./modules/spend-cap/session-hold-router"; // KOD-10
import { quotaRouter } from "./modules/spend-cap/quota-router"; // EK4-06
import { usageReportRouter } from "./modules/spend-cap/usage-report-router"; // MAL-01 b
import { initExternalPoller, stopExternalPoller } from "./modules/external/poller";
import { initHealthAlerts, stopHealthAlerts } from "./modules/external/health-alert";
import { governanceRouter } from "./modules/governance/router";
import { onboardingRouter } from "./modules/onboarding/router";
import { onboardingForgeRouter } from "./modules/onboarding-forge/router";
import { growthRouter } from "./modules/growth/router";
import { authRouter } from "./modules/auth/auth.router";
import { ssoConfigRouter, ssoAuthRouter } from "./modules/sso/sso.router";
import { voiceRouter, voiceWebhookRouter } from "./modules/voice/voice.router";
import { outsideAskRouter } from "./modules/external/outside-ask-routes";
import { researchRouter } from "./modules/research/research.router";
import { slackRouter } from "./modules/slack/router";
import { marketplaceRouter } from "./modules/marketplace/marketplace.router";
import { skillsRegistryRouter } from "./modules/skills-registry/skills.router";
import { consumeBodyParser, skillInstallRouter } from "./modules/skill-install/router";
import { teamSkillsRouter } from "./modules/team-skills/router";
import { templatesRouter } from "./modules/templates/templates.router";
import { benchRouter } from "./modules/bench/bench.router";
import { benchCompareRouter } from "./modules/bench/bench-compare.router";
import { opsRouter, serverFlagState } from "./modules/ops/router";
import { accountClosureRouter } from "./modules/ops/account-closure.router";
import { secondStepOpsRouter } from "./modules/ops/second-step.router";
import { createReadLatencyMetrics } from "./middleware/readLatency";
import { accountMailState } from "./integrations/account-mail";
import { createHealthHandlers, markShuttingDown, isShuttingDown, readyDrainDelayMs } from "./lib/health";
import { seedBenchSuites } from "./modules/bench/bench.service";
import { userRouter } from "./modules/user/user.router";
import { deviceRouter } from "./modules/device/router";
import { exportRouter } from "./modules/export/router";
import { licenseRouter } from "./modules/license/license.router";
import { starterRouter } from "./modules/starter/starter.router";
import { integrationRouter } from "./modules/integration/router";
import { settingsRouter } from "./modules/settings/router";
import { memberProviderKeysRouter } from "./modules/settings/member-provider-keys-router";
import { egressRulesRouter } from "./modules/settings/egress-rules-router";
import { agentVersionRouter } from "./modules/agent/version-router";
import { tenantRepoRouter } from "./modules/repo-allowlist/router";
import { collaborationRouter } from "./modules/collaboration/router";
import { abTestRouter } from "./modules/ab-test/router";
import { mediaRouter } from "./modules/media/media.router";
import { initMediaSweep, stopMediaSweep } from "./modules/media/media-assets";
import { initVideoFetch, stopVideoFetch } from "./modules/media/kept-video";
import { startupSchedulePolicy } from "./modules/pipeline/schedule-policy";
import { initPipelineRunner, initScheduledPipelines, initScheduledTickWorker, stopScheduledPipelines } from "./modules/pipeline/runner";
import { closeWorkers } from "./lib/queue";
import { initOutreachWorker } from "./modules/outreach/sequence-runner";
import { initLostStepSweeper, stopLostStepSweeper } from "./modules/outreach/lost-steps";
import { initConsolidationCron, stopConsolidationCron } from "./modules/memory/consolidation-cron";
import { initApprovalExpiryCron, stopApprovalExpiryCron } from "./modules/approval/expiry-cron";
import { initJobAlerts, stopJobAlerts } from "./modules/inbox/job-alert";
import { initBudgetAlertDelivery, stopBudgetAlertDelivery } from "./modules/spend-cap/alert-delivery";
import { agentBudgetRouter } from "./modules/spend-cap/agent-budget-router"; // AJS-03 b
import { initPendingSweeper, stopPendingSweeper } from "./modules/run/pending-sweeper";
import { initOwnerSweeper, stopOwnerSweeper } from "./modules/run/owner-sweeper";
import { initStallNotices, stopStallNotices } from "./modules/run/executor-stall-notice";
import { initApprovalResumeSweeper, stopApprovalResumeSweeper } from "./modules/run/approval-resume-sweeper";
import { initIapReverifySweeper, stopIapReverifySweeper } from "./modules/billing/iap/reverify-sweeper";
import { initHoldSettlement, stopHoldSettlement } from "./lib/hold-settlement";
import { initSubscriptionEndSweeper, stopSubscriptionEndSweeper } from "./modules/billing/subscription-end";
import { initConversationSweep, stopConversationSweep } from "./modules/research/conversation-sweep";
import { initApprovalCleanup, stopApprovalCleanup } from "./modules/skill-install/approval-cleanup";

// Import tool registry to trigger tool registration on startup
import "./modules/agent/registry";

import { capturePairingHandle } from "./modules/device-pairing/handle";
import { watchDecisionRouter } from "./modules/device-pairing/watch-router";
import { pairedStopRouter } from "./modules/device-pairing/stop-router";
import { artifactReviewMount } from "./modules/approval/artifact-review-mount";
import { configurePairedApprovals } from "./modules/approval/paired-approval";
import { configurePairedSender } from "./lib/paired-sender";
import { bootstrapPairing } from "./lib/pairing-bootstrap";
import { pairingRouter } from "./modules/device-pairing/router";
import { devicePairing } from "@braavo/core";
import { rateLimit as pairingRateLimit } from "./middleware/rateLimit";

const app = express();
const pairing = express.Router();


// Trust N reverse proxies so that req.ip resolves to the true client IP
// rather than the proxy's IP — critical for rate limiting (otherwise
// all traffic shares one bucket) and audit log accuracy.
//
//   dev (no proxy):                TRUST_PROXY_HOPS=0
//   prod with nginx only:          TRUST_PROXY_HOPS=1
//   prod with Cloudflare + nginx:  TRUST_PROXY_HOPS=2
//
// MISCONFIGURATION RISK: setting hops higher than reality lets a client
// inject arbitrary X-Forwarded-For headers and spoof their IP. Setting
// it lower than reality collapses the rate-limit bucket onto the proxy
// IP. Both fail open in different directions; the env knob makes the
// cutover atomic with the DNS swap to Cloudflare.
const trustProxyHops = env.NODE_ENV === "production" ? env.TRUST_PROXY_HOPS : 0;
app.set("trust proxy", trustProxyHops);

// Global middleware
// Reject insecure or URL-bearing pairing traffic before request logging.
app.use((req, res, next) => {
  if (req.headers["x-braavo-pairing-handle"] !== undefined ||
      /^\/api\/v1\/(auth\/pairing-session|device-pairing)(?:\/|$)/i.test(req.path.replace(/\/+/g, "/"))) {
    res.set("Cache-Control", "private, no-store");
    if (!req.secure || req.originalUrl !== req.path || req.path.includes("//")) {
      res.status(400).end();
      return;
    }
  }
  next();
});
// Keep OAuth redirects, cookies, codes and signed payloads out of HTTP
// logging and error capture. This integration has no implicit credentials.
const customerSlack = express.Router();
if (process.env.SLACK_CUSTOMER_OAUTH === "true") {
  const { SLACK_CLIENT_ID: client, SLACK_CLIENT_SECRET: secret, SLACK_SIGNING_SECRET: signing,
    SLACK_APP_ID: appId, SLACK_INSTALL_KEY: key } = process.env;
  if (!client || !secret || !signing || !appId || !key || !/^[a-f0-9]{64}$/.test(key) ||
      env.API_PUBLIC_URL !== "https://braavolabs.com" || !env.RLS_BIND_SYSTEM_SCOPE) {
    throw new Error("Incomplete Slack OAuth configuration");
  }
  customerSlack.use(slackRouter({
    client, secret, signing, app: appId, key: Buffer.from(key, "hex"),
    callback: env.API_PUBLIC_URL + "/api/v1/slack/callback",
  }, redis));
}
app.use("/api/v1/slack", customerSlack, (_req, res) => { res.sendStatus(404); });
app.use(capturePairingHandle);
app.use(requestId);
app.use(clientErrorMetrics);
// Sentry request scope — sets requestId/path tags so captured exceptions
// downstream can be filtered. No-op when SENTRY_DSN unset.
app.use(sentryRequestHandler);
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        fontSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'", env.APP_URL],
        // MED-3 fix: explicit frame-ancestors. X-Frame-Options DENY is
        // already set by securityHeaders middleware, but modern browsers
        // honor frame-ancestors over X-Frame-Options when both are
        // present. "none" forbids any embedding — defense against
        // clickjacking on the API origin.
        frameAncestors: ["'none'"],
      },
    },
    hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  }),
);
app.use(securityHeaders);
// APP_URL plus exact comma-separated extras; development keeps local origins.
// Production Compose supplies the official APP default with an explicit opt-out.
app.use(cors(createCorsOptions(env.NODE_ENV, env.APP_URL, process.env.ALLOWED_ORIGINS)));
app.use(compression());
app.use(pinoHttp({
  logger,
  // Redact sensitive fields from request/response logs (defense-in-depth).
  // The standard pino-http req serializer does not write the request body, so
  // the `req.body.*` paths are protective only: they matter if a custom
  // serializer or customProps ever adds the body. Headers (authorization,
  // cookies, signatures) are the live risk. See lib/http-log-redact.ts.
  redact: httpLogRedact,
  // Addresses are written up to their path.
  serializers: httpLogSerializers,
}));

// Webhook routers MUST be mounted BEFORE the global JSON parser. They sign
// the raw request bytes; once express.json() consumes the stream, route-
// level express.raw() can no longer recover it and signature verification
// fails. pinoHttp is mounted above so HTTP access logs still cover them.
// MOUNT ORDER RULE (BR-P0-004): when one mount path is a prefix of another,
// the MORE SPECIFIC path is mounted FIRST. Express matches mounts in order, and
// a general router that applies authMiddleware through a PATHLESS
// `router.use(subRouter)` shadows every path beneath it — which silently 401'd
// the Apple/Google store webhooks under /billing/iap for months. The invariant
// is enforced by __tests__/mount-order-invariant.test.ts; do not reorder these
// so that a general prefix precedes a specific one.
// Voice provider webhooks (Vapi / Twilio / Retell / custom) — raw-body +
// provider-specific HMAC; mounted before the json parser AND before the
// broader /hooks mounts below.
app.use("/hooks/voice", voiceWebhookRouter);
// OTO-02: an outside flow asks for an approval. Three segments, so it is never the two of a company's own hook below.
app.use("/hooks/outside/asks", outsideAskRouter);
app.use("/hooks", stripeWebhookRouter);
// Generic external webhook router — uses raw body + per-company HMAC for
// signature verification (key/whitespace mutations on a parsed body would
// otherwise allow an attacker to mutate a captured signed payload).
app.use("/hooks", webhookRouter);

// BRA-301: the Apple notification endpoint is public; its real body is about 19 KB. Its own parser (128 kb) comes
// BEFORE the global one (which skips a body that is already parsed), so a request cannot make us read 1 MB. It is
// mounted without a path on purpose: it matches every spelling Express would still route to the handler (doubled
// slash, trailing slash, letter case), not only the canonical one.
app.use(appleNotifyBodyParser());

// JSON body limit tightened to 1mb — typical API payloads are <100KB.
// Larger-than-necessary limit is a DoS vector (memory exhaustion via oversized POSTs).
app.use("/api/v1/device-pairing", express.json({ limit: "8kb" }));
// ENT-03: the one call that sends the signed revocation list back; its own parser, after the sign-in.
app.use("/api/v1/skill-install/v1/consume", consumeBodyParser());
app.use(express.json({ limit: "1mb" }));

// Health check — exposed at BOTH /health (Docker healthcheck, k8s liveness)
// and /api/v1/health (UptimeRobot, BetterStack, anything that probes the
// canonical API path). Same handler, two routes — cheap to ship, expensive
// to forget when an external monitor expects /api/v1/health and silently
// false-pages.
//
// /ready (and /api/v1/ready) is the readiness probe: 503 when db/redis is
// down or the process is shutting down. Docker's healthcheck stays on /health.
// Per-dependency detail and on/off flag state require x-health-probe-key.
const { healthHandler, readyHandler } = createHealthHandlers({
  checkDatabase: assertDatabaseIsReadable,
  checkRedis: () => redis.ping(),
  flagState: () => serverFlagState(),
  release: () => getReleaseInfo(),
  accountMail: accountMailState,
});

app.get("/health", healthHandler);
app.get("/ready", readyHandler);

// API routes
const api = express.Router();
// /api/v1/health alias (same handler as /health) for external probes.
api.get("/health", healthHandler);
api.get("/ready", readyHandler);
// Keep probe traffic out of the read SLO, including both /api/v1 aliases.
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) api.use(createReadLatencyMetrics());
// EK1-06: asks the calling app for its proof on routes that start a model, a run
// or a call. Before every router; passes everything on while
// GENERATION_CALLER_IDENTITY is off.
api.use(generationCallerGate());
// Public one-click unsubscribe (signed token, no auth). Own prefix, mounted
// before any general router.
api.use("/public/unsubscribe", unsubscribeRouter);
// SSO auth flow shares the same /auth/* prefix so the redirect-based
// sign-in surfaces (Google / GitHub / SSO) live in one mental model. Mounted
// BEFORE /auth per the mount-order rule above.
api.use("/auth/sso", ssoAuthRouter);
api.use("/auth", authRouter);
api.use("/device-pairing/v1", pairing);
// SSO config CRUD is a tenant-admin surface — mounted under /sso/* so
// it's clearly separate from auth flows.
api.use("/sso", ssoConfigRouter);
// Voice agent CRUD + outbound dial endpoints.
api.use("/voice", voiceRouter);
// Autonomous web research sessions.
api.use("/research", researchRouter);
// Medya orkestrasyonu (FAZ E) — BYOK-only image+TTS, zorunlu maliyet-ack, sağlayıcı-CDN passthrough
api.use("/media", mediaRouter);
// Company-template marketplace. Mounted BEFORE /marketplace: marketplaceRouter
// applies authMiddleware via a PATHLESS `marketplaceRouter.use(tenantRouter)`,
// which otherwise shadows every /marketplace/templates/* path.
api.use("/marketplace/templates", templatesRouter);
// Connector marketplace (public catalog + tenant install surface).
api.use("/marketplace", marketplaceRouter);
// BRA-P1-05-N1: ADMIN+ compare measurement (fake provider). BEFORE the public router.
api.use("/bench/compare", benchCompareRouter);
// Community skill registry: signed, reviewed SKILL.md packages and a revocation list.
api.use("/skills", skillsRegistryRouter);
// BRA-483 ENT-03: trusted skill install issuer. 404 while SKILL_INSTALL_AUTHORITY is off.
api.use("/skill-install/v1", skillInstallRouter());
// EKP-12: skill texts a company shares with its members. 404 while TEAM_SKILLS is off.
api.use("/team-skills", teamSkillsRouter);
// Public Braavolabs Bench leaderboard.
api.use("/bench", benchRouter);
// Platform-admin-only: close the account of a person under 18. 404 while ACCOUNT_CLOSURE is off.
api.use("/ops/account-closures", accountClosureRouter);
api.use("/ops/second-step", secondStepOpsRouter);
// BRA-OPS-02: platform-admin-only, read-only server flag state.
api.use("/ops", opsRouter);
api.use("/users", userRouter);
api.use("/devices", deviceRouter);
api.use("/companies", deployHealthRouter); // KOD-13: /:id/deploy-health, /:id/repair-rounds
api.use("/companies", companyRouter);
api.use("/pipelines", pipelineRouter);
api.use("/runs", runRouter);
// BRA-428 G21: desktop/CLI executor transport (owner token + enrolled key). 404 while EXECUTOR_CONTRACT is off.
api.use("/executor/v1", executorRouter());
// BRA-424 KOD-09: coding completion receipt for the CLI CompletionAuthority. 404 while CODING_COMPLETION_RECEIPTS is off.
api.use("/coding-completions/v1", codingCompletionRouter());
api.use("/jobs", jobsRouter);
// BRA-413 AJS-10: Telegram update intake and phone confirmation. 404 while TELEGRAM_CHANNEL is off.
api.use("/telegram/v1", telegramRouter());
// Tenant-wide handoff ledger list (E3/T5) — the per-run history lives under
// /runs/:id/handoffs on runRouter; this is the cross-run "what's waiting for a
// takeover" surface for the CLI/panel.
api.use("/handoffs", handoffRouter);
api.use("/approvals", approvalRouter);
// BRA-474 ONY-06 c: site permission list/check/revoke with the policy epoch. 404 while EXECUTOR_CONTRACT or EXACT_ACTION_APPROVAL is off.
api.use("/site-permissions/v1", sitePermissionRouter());
// BRA-435 MOB-12: Watch keys, single-use grants and decisions (phone side). 404 while WATCH_DECISIONS is off.
api.use("/watch-decisions/v1", watchDecisionRouter());
// BRA-408 AJS-08 b: signed phone Stop record (never stops the run itself). 404 while PAIRED_PHONE_STOP is off.
api.use("/paired-stops/v1", pairedStopRouter());
// BRA-434 KOD-07: a plan or spec from the CLI, read and signed on the phone. Starts nothing. 404 while ARTIFACT_REVIEW is off.
api.use("/artifact-review/v1", artifactReviewMount());
api.use("/approval-frames/v1", approvalFrameRouter()); // BIL-05: 404 unless APPROVAL_FRAMES (OFF)
// BRA-532 (SOH-11): trusted document selection bridge, 404 while KNOWLEDGE_SELECTION is off.
api.use("/memory", knowledgeSelectionHttpRouter());
api.use("/memory", memoryRouter);
api.use("/drafts", draftRouter);
api.use("/dashboard", dashboardRouter);
// BRA-240 PR-B: tenant-wide "waiting on you" counts (bell, sidebar badge, inbox strip).
api.use("/inbox", inboxRouter);
api.use("/crm", crmRouter);
api.use("/outreach", outreachRouter);
// Mobile IAP entitlement bridge — mounted under /billing/iap so the path
// stays clearly under "billing" but lives in its own module to avoid
// piling Apple/Google verification logic into the Stripe-centric router.
//
// MUST be mounted BEFORE /billing. billingRouter contains a PATHLESS
// `billingRouter.use(authedRouter)` whose authMiddleware therefore matches
// every /billing/** path, /billing/iap/** included. With /billing first,
// Apple's App Store Server Notifications V2 and Google Play's RTDN Pub/Sub
// push both received 401 and never reached their handlers — renewals,
// cancellations, refunds and grace transitions never updated
// MobileSubscription. See modules/billing/iap/__tests__/mount-order.test.ts,
// which drives the real routers through a real app in this exact order.
api.use("/billing/iap", iapRouter);
api.use("/billing", billingRouter);
api.use("/governance", governanceRouter);
// Forge provider-setup wizard (FAZ1-1C) — independent surface from the
// Faz-8 hero-company onboarding; own catalogue/validate/status. Mounted BEFORE
// /onboarding per the mount-order rule above.
api.use("/onboarding/forge", onboardingForgeRouter);
api.use("/onboarding", onboardingRouter);
api.use("/growth", growthRouter);
api.use("/export", exportRouter);
api.use("/license", licenseRouter);
api.use("/starters", starterRouter);
api.use("/integrations", integrationRouter);
api.use("/settings", settingsRouter);
api.use("/member-provider-keys", memberProviderKeysRouter); // EKP-03, MEMBER_PROVIDER_KEYS (OFF)
api.use("/egress-rules", egressRulesRouter); // ONY-09, EGRESS_RULES_APPROVAL (OFF)
api.use("/agents", agentVersionRouter);
api.use("/agents", agentBudgetRouter); // AJS-03 b: PATCH /agents/:id/budget
api.use("/tenant-repos", tenantRepoRouter);
api.use("/ab-tests", abTestRouter);
api.use("/collaboration", collaborationRouter);
api.use("/webhooks", webhookTemplateRouter);
api.use("/automation-imports", automationImporterRouter);
api.use("/external-connections", externalRouter);
// Cloud-broker relay control plane (first slice) — local desktop/CLI
// sessions (Lane-A/B, R6 computer-use) mirror activity up and receive
// operator commands down, tenant-scoped. See modules/relay/router.ts.
api.use("/relay", relayRouter);
api.use("/spend/session-holds", sessionHoldRouter); // KOD-10: 404 unless PROVIDER_SPEND_CAP=true; before "/spend"
api.use("/quotas", quotaRouter); // EK4-06: report only, 404 unless HOSTED_USAGE_METER=true
api.use("/spend", usageReportRouter); // MAL-01 b: client usage reports, 404 unless PROVIDER_SPEND_CAP=true

app.use("/api/v1", api);

// Error handler (must be last)
// Sentry error handler runs BEFORE the app's error handler so it captures
// the exception with full request context. The app's handler still owns
// the response shape sent to the client.
app.use(sentryErrorHandler);
app.use(errorHandler);

async function startServer() {
const authority = await bootstrapPairing();
if (authority && process.env.PAIRING_PASSWORD_SESSIONS === "true") {
  if (process.env.PAIRED_APPROVAL_OUTBOX === "true") configurePairedApprovals(configurePairedSender(authority.transaction));
  pairing.use(pairingRateLimit({ keyPrefix: "rl:pairing", windowMs: 60_000, maxRequests: 60, identify: req => req.ip }));
  pairing.use(pairingRouter(devicePairing, authority.transaction));
}
let stopKnowledgeSelectionSweep: (() => void) | undefined;
const server = app.listen(env.API_PORT, env.API_HOST, () => {
  logger.info(`Braavolabs API running on ${env.API_HOST}:${env.API_PORT}`);
  logSwitchOrder();

  // Initialize pipeline runner (BullMQ worker)
  initPipelineRunner(startupSchedulePolicy());

  // Initialize the scheduled-tick worker — consumes JobScheduler-produced
  // scheduled-run jobs. Deliberately NOT switched off by RUN_WORKER_ENABLED=false: a tick only
  // creates a Run and enqueues an execute-run job (the pipeline-runs consumer, i.e. the dedicated
  // worker when there is one, executes it). The dedicated worker also starts this consumer, so the
  // pipeline-schedules queue then has two; BullMQ hands each job to one of them and claimTickSlot
  // de-duplicates the tick slot. Coupled to this process alongside initPipelineRunner.
  initScheduledTickWorker(startupSchedulePolicy());

  // Reconcile scheduled pipelines against Redis (register desired, drop
  // orphans). app.listen's callback can't await, so run it as a tracked
  // async IIFE and log any failure rather than silently swallowing it.
  void (async () => {
    try {
      await initScheduledPipelines();
    } catch (err) {
      logger.error({ err }, "Failed to reconcile scheduled pipelines on boot");
    }
  })();

  // Initialize outreach sequence worker
  initOutreachWorker();
  initLostStepSweeper(); // no-op unless sequences and contact mail are on and configured

  // Initialize memory consolidation cron (daily)
  initConsolidationCron();

  // Initialize approval expiry cron (hourly, 24h TTL — auto-rejects
  // forgotten pending approvals so their runs don't permanently hold
  // a slot in the tenant's monthly quota)
  initApprovalExpiryCron();

  // BRA-P0-03e: PENDING koşu süpürücüsü (5 dk) — enqueue öncesi süreç ölümünde kuyruksuz kalan
  // PENDING koşuyu yeniden kuyruğa alır (≤24 sa) ya da FAILED yapar (>24 sa).
  initPendingSweeper();
  initOwnerSweeper(); // GUV-03: no-op unless RUN_SINGLE_OWNER=true
  initApprovalResumeSweeper(); // ENT-10: continues a run whose queueing failed after an approval
  initJobAlerts();
  initBudgetAlertDelivery(); // AJS-03: no-op unless BUDGET_ALERT_DELIVERY=true
  initStallNotices(redis); // BIL-01: no-op unless COMPUTER_STALL_EVENTS=true on top of the executor contract
  initIapReverifySweeper(); // BRA-297a: no-op while IAP_REVERIFY_ENABLED=false (default)
  initSubscriptionEndSweeper(); // ends web subscriptions of deleted accounts that the provider has not confirmed yet
  initHoldSettlement(); // MAL-01: closes stale open holds at their worst case; with PROVIDER_SPEND_CAP off it only looks while none is open
  initConversationSweep(); // EK1-04: no-op unless the conversation flags are on; closes conversations idle for 7 days
  initMediaSweep(); // deletes pictures and sounds agents made once their 30 days are over
  initVideoFetch(); // fetches the videos agents started; a look at the database alone while none is on its way
  initApprovalCleanup(); // ENT-03: no-op unless SKILL_INSTALL_APPROVAL_CLEANUP=true; deletes install approvals 30 days after their expiry

  // Initialize the external-automation poller (30s tick) — mirrors connected
  // n8n/Make/Zapier executions into ExternalRun for the unified dashboard.
  initExternalPoller();
  initHealthAlerts(); // MOB-14: no-op unless EXTERNAL_AUTOMATION_ALERTS=true and EXTERNAL_AUTOMATION_HEALTH=true

  // BRA-532 (SOH-11): destroys selection state when KNOWLEDGE_SELECTION is turned off without traffic.
  stopKnowledgeSelectionSweep = startKnowledgeSelectionSweep();

  // Seed Braavolabs Bench suites on every boot — idempotent upsert
  // so the suites table tracks code changes without a manual step.
  seedBenchSuites().catch((err) => {
    logger.error({ err }, "Failed to seed bench suites");
  });
});

// Process-wide error handlers — Sentry's express middleware only catches
// errors that flow through the request pipeline; BullMQ workers, cron
// callbacks, and bare `setInterval` tasks throw outside that path. These
// handlers ensure those errors land in Sentry too. uncaughtException is
// a "process is in a bad state" signal — log it and exit so the container
// orchestrator restarts us into a clean process.
process.on("unhandledRejection", (reason: unknown) => {
  logger.error({ err: reason }, "Unhandled promise rejection");
  try { captureException(reason, { source: "unhandledRejection" }); } catch { /* swallow */ }
});

process.on("uncaughtException", (err: Error) => {
  logger.fatal({ err }, "Uncaught exception — exiting");
  try { captureException(err, { source: "uncaughtException" }); } catch { /* swallow */ }
  // Give Sentry/Pino a brief window to flush before the kernel kills us.
  setTimeout(() => process.exit(1), 1000).unref();
});

// Graceful shutdown
const closeHttpServer = createHttpCloser(server, {
  timeoutMs: 8_000,
  onTimeout: () => logger.warn("HTTP drain timed out — dropping remaining connections"),
});
let shuttingDown = false;
process.on("SIGTERM", async () => {
  if (shuttingDown || isShuttingDown()) {
    logger.info("SIGTERM received again — shutdown already in progress");
    return;
  }
  shuttingDown = true;
  markShuttingDown(); // /ready now returns 503 so the proxy stops routing here
  logger.info("SIGTERM received — shutting down gracefully");

  // Force exit after 30s if graceful shutdown hangs
  const forceTimeout = setTimeout(() => {
    logger.error("Forced shutdown after 30 seconds");
    process.exit(1);
  }, 30_000);
  forceTimeout.unref();

  // Give the proxy a moment to observe /ready = 503 and stop routing here.
  const drainDelay = readyDrainDelayMs();
  if (drainDelay > 0) await new Promise((r) => setTimeout(r, drainDelay));

  // Stop accepting new connections and let in-flight requests finish (bounded).
  await closeHttpServer();

  stopScheduledPipelines();
  stopConsolidationCron();
  stopApprovalExpiryCron();
  stopPendingSweeper();
  stopOwnerSweeper();
  stopLostStepSweeper();
  stopApprovalResumeSweeper();
  await stopJobAlerts();
  await stopBudgetAlertDelivery();
  await stopStallNotices();
  stopIapReverifySweeper();
  stopSubscriptionEndSweeper();
  stopHoldSettlement();
  stopConversationSweep();
  stopApprovalCleanup();
  stopMediaSweep();
  stopVideoFetch();
  stopExternalPoller();
  await stopHealthAlerts();
  stopKnowledgeSelectionSweep?.();

  // Drain BullMQ workers first: stop taking jobs and let in-flight runs finish
  // (bounded; stragglers are re-queued by BullMQ's stall check) BEFORE Redis
  // and Prisma are closed underneath them.
  try { await closeWorkers(); } catch (e) { logger.warn({ err: e }, "Worker drain failed during shutdown"); }
  await (await import("./modules/approval/phone-control")).drainPhoneControls();

  // Close Redis
  try { await redis.quit(); } catch (e) { logger.warn({ err: e }, "Redis close failed during shutdown"); }

  // Disconnect Prisma
  await authority?.disconnect();
  try { await prisma.$disconnect(); } catch (e) { logger.warn({ err: e }, "Prisma disconnect failed during shutdown"); }

  await shutdownTelemetry();
  process.exit(0);
});

process.on("SIGINT", async () => {
  logger.info("SIGINT received — shutting down");
  process.emit("SIGTERM" as any);
});

}

export const startup = startServer().catch(() => {
  logger.fatal("API startup failed");
  process.exit(1);
});
export default app;
