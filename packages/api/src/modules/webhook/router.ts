import { assertSeat } from "../team-seats/gate";
import { assertPlaybookEdit } from "../templates/playbook";
import { Prisma } from "@prisma/client";
import { memberCompany } from "../../lib/company-scope";
import { Router, raw } from "express";
import crypto from "crypto";
import { z } from "zod";
import { prisma, tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { logger } from "../../lib/logger";
import { checkScheduleEdit, policyEnabled } from "../pipeline/schedule-policy";
import { enqueueRun } from "../pipeline/runner";
import { claimQuota, releaseQuota } from "../billing/metering";
import { sameUtcMonth } from "../billing/period";
import { isJobStateDualWriteEnabled, tryWriteReceipt } from "../run/transition";
import { getWebhookTemplates, getWebhookTemplateById, getWebhookTemplateCategories } from "./templates";
import { canonicalEvent, decideTrigger, originEvidence, triggerOriginGateEnabled, type TriggerRefusal } from "./trigger-origin";
import { deployHealthCorrelationEnabled, recordDeployHealth } from "./deploy-health";
import {
  SOURCE_HEADER, activeSourceSecret, decideIntake, describeGrants, intakeSourcesOf, isIntakeSourceId,
  sourceIntakeAuthEnabled, withGrant, withRevokedGrant, type IntakeRefusal, type IntakeSourceId,
} from "./intake-source";
import {
  SIGNATURE_HEADERS, credentialSlot, decideProvider,
  describeProviderSignatures, hasProviderCredential, isStoredProvider, matchNative, namesEvent, parseProviderCredential,
  readNativeSignature, replayIdentity, signedTimeMs, withProviderCredential, withRevokedProviderCredential,
  type CredentialSlot, type NativeMatch, type ProviderRefusal, type SignatureProvider, type StoredProvider,
} from "./provider-signature";
import { ReplayMarker } from "./replay-marker";
import { requirePermission } from "../../middleware/require-permission";
import { authMiddleware } from "../../middleware/auth";
import { systemScope } from "../../middleware/system-scope";
import { AppError } from "../../middleware/error";
import { env } from "../../config/env";
import { redis } from "../../lib/redis";
import { onlyOnComputer } from "../run/computer-task";

const webhookParamsSchema = z.object({
  companySlug: z.string().min(1).max(100).regex(/^[a-z0-9-]+$/),
  event: z.string().min(1).max(100).regex(/^[a-z0-9_.]+$/),
});

export const webhookRouter = Router();
const NO_GRANT_KEY = crypto.randomBytes(32).toString("hex");

/**
 * Our Redis client queues commands while disconnected instead of rejecting them
 * (maxRetriesPerRequest null), so an outage would hang the delivery: with the origin gate on, a
 * call that takes this long counts as Redis being down.
 */
const REDIS_WAIT_MS = 2_000;
function withinRedisWait<T>(call: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Redis did not answer in time")), REDIS_WAIT_MS);
  });
  return Promise.race([call, late]).finally(() => clearTimeout(timer));
}
// BR-P0-004: signature-verified provider ingress (per-company HMAC).

// POST /hooks/:companySlug/:event — handle external webhooks.
//
// Signature verification is over the **raw request bytes**, not over a
// re-serialized JSON. JSON.stringify(req.body) is not byte-stable across
// producers (key order, escape forms, whitespace) and would let an
// attacker who replays a captured signed payload mutate the body without
// invalidating the signature. The Stripe webhook handler uses the same
// pattern — we mirror it here.
webhookRouter.post(
  "/:companySlug/:event", systemScope("webhook:external"),
  // type:'*/*' captures every Content-Type — different providers send
  // application/json, text/plain, or x-www-form-urlencoded; the HMAC
  // is over raw bytes regardless. 1mb cap matches the global JSON
  // parser to avoid memory-exhaustion DoS.
  raw({ type: "*/*", limit: "1mb" }),
  async (req, res, next) => {
    // OTO-09 b: the replay marker of a provider-native delivery. It is dropped when the delivery ends
    // without having started anything, so a retry or a manual redelivery is not lost.
    let marker: ReplayMarker | null = null;
    let startedAny = false;
    const gate = triggerOriginGateEnabled();
    const bounded = <T>(call: Promise<T>): Promise<T> => (gate ? withinRedisWait(call) : call);
    try {
      const { companySlug, event } = webhookParamsSchema.parse(req.params);

      // Per-slug rate limit BEFORE the DB lookup. The earlier handler
      // looked up the company row on every request — at ~1ms a piece
      // an attacker hammering a known popular slug from 100 IPs
      // (under nginx's 5r/s/IP edge cap that's 500 lookups/sec) still
      // saturates the planner. A Redis-backed slug bucket (300 req/min
      // is comfortably above any legitimate provider's burst rate)
      // makes those attacks cheap to absorb without involving Postgres.
      // Fail-open is acceptable here: real signature verification is
      // the actual security gate; the rate-limit is just DoS hygiene.
      try {
        const rlKey = `rl:webhook:slug:${companySlug}`;
        // The expiry is chained to the count, not to our waiting for it: a count that Redis only
        // executes after the wait below gave up must still expire, or the slug would stay at 429.
        const rlCount = await bounded(redis.incr(rlKey).then(async (count) => {
          if (count === 1) await redis.expire(rlKey, 60);
          return count;
        }));
        if (rlCount > 300) {
          res.status(429).json({ error: "Webhook rate limit exceeded for this slug" });
          return;
        }
      } catch {
        /* Redis down — proceed (the signature check + HMAC compare is
           the security gate, not this DoS shield). */
      }

      // Header + replay-window checks first — they're company-independent
      // and cheap, so reject malformed/expired deliveries before resolving
      // candidates or computing any HMAC.
      const signature = req.headers["x-webhook-signature"] as string | undefined;
      const timestamp = req.headers["x-webhook-timestamp"] as string | undefined;
      // OTO-09 b: with the origin gate on, a delivery without our own signature may carry the
      // provider's (GitHub, Stripe, Shopify, SendGrid). X-Webhook-Source belongs to our scheme.
      const native = gate && !signature ? readNativeSignature(req.headers) : null;
      if (native === "invalid" || (native && req.headers[SOURCE_HEADER] !== undefined)) {
        res.status(401).json({ error: "Invalid webhook signature" });
        return;
      }
      if (!signature && !native) {
        res.status(401).json({ error: "Missing X-Webhook-Signature header" });
        return;
      }
      // Replay protection: require the timestamp header so a captured
      // signed payload can't be replayed forever, and bind it into the
      // signed bytes below.
      if (!native && !timestamp) {
        res.status(401).json({ error: "Missing X-Webhook-Timestamp header" });
        return;
      }
      let ts = parseInt(timestamp ?? "", 10);
      if (!native && (isNaN(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000)) {
        res.status(401).json({ error: "Webhook timestamp too old or invalid" });
        return;
      }

      // FINDINGS H1 — `Company.slug` is unique only per-tenant
      // (@@unique([tenantId, slug])), NOT globally. The old
      // `findFirst({ slug, status })` returned an arbitrary first match
      // across ALL tenants, so two tenants sharing a slug (onboarding /
      // automation-importer emit predictable slugs like
      // "imported-automations") could have a correctly-signed delivery
      // resolve to the WRONG tenant's row. Resolve every ACTIVE candidate
      // and disambiguate by which one's per-company secret actually
      // validates the signature — eliminating cross-tenant misrouting
      // while staying backward-compatible for the common single-match case.
      const candidates = await prisma.company.findMany({
        where: { slug: companySlug, status: "ACTIVE" },
        take: 25,
      });
      if (candidates.length === 0) {
        res.status(404).json({ error: "Company not found" });
        return;
      }

      // Express's `raw()` parser leaves a Buffer on req.body. If the body
      // hasn't been parsed (e.g. no Content-Type header), normalize to an
      // empty buffer so the signed payload is well-defined.
      const rawBuffer: Buffer = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from("");
      // Timestamp is required (above), so always bind it into the signed
      // payload — never sign the raw body alone.
      const signedPayload = Buffer.concat([Buffer.from(`${timestamp}.`), rawBuffer]);
      const sigBuf = Buffer.from(signature ?? "");

      // ENT-07: with SOURCE_INTAKE_AUTH (and the OTO-09 gate) on, a delivery that names its
      // issue/chat source is verified ONLY with that source's own grant secret, never with the
      // company-wide secret. Without the header the company-wide secret is used and the delivery
      // proves no source (verifiedSource null).
      // ENT-07 b (transition, flag off): a header naming a known source is tried with that
      // source's active grant FIRST and, if it does not verify, with the company secret (dual
      // accept). A grant-verified delivery is then held to the same rule as with the flag on
      // (only that source's intake pipelines, decideIntake below), so senders can switch to their
      // grant before activation and turning the flag on or off changes nothing for them. An
      // unknown header value stays ignored while the flag is off (legacy).
      const intakeAuth = sourceIntakeAuthEnabled();
      const rawSource = req.headers[SOURCE_HEADER];
      const sourceHeader = typeof rawSource === "string" ? rawSource.trim().toLowerCase() : rawSource;
      const namedSource: IntakeSourceId | null = isIntakeSourceId(sourceHeader) ? sourceHeader : null;
      if (intakeAuth && rawSource !== undefined && !namedSource) {
        res.status(401).json({ error: "Unknown webhook source" });
        return;
      }
      let verifiedSource: IntakeSourceId | null = null;

      // Per-company secret only — the previous `process.env.WEBHOOK_SECRET`
      // fallback was a process-wide global, so any tenant that learned the
      // value could sign payloads for any other tenant's hook.
      const signatureMatches = (secret: unknown): boolean => {
        if (!secret || typeof secret !== "string") return false;
        const expectedBuf = Buffer.from(
          crypto.createHmac("sha256", secret).update(signedPayload).digest("hex"),
        );
        return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
      };
      let company: (typeof candidates)[number] | undefined;
      let sawConfiguredSecret = false;
      let nativeMatch: NativeMatch<(typeof candidates)[number]> | null = null;
      if (native) {
        nativeMatch = matchNative(native, candidates, rawBuffer, event);
        if (!nativeMatch) {
          // One answer whether or not a credential is configured (no probing).
          res.status(401).json({ error: "Invalid webhook signature" });
          return;
        }
        company = nativeMatch.company;
        verifiedSource = nativeMatch.verifiedSource;
      }
      for (const candidate of native ? [] : candidates) {
        const grantSecret = namedSource ? activeSourceSecret(candidate.config, namedSource) : undefined;
        // A named source always costs one HMAC, granted or not, so timing does not tell whether a
        // grant exists (the dummy key is random per process and never verifies anything).
        const grantMatches = namedSource ? signatureMatches(grantSecret ?? NO_GRANT_KEY) : false;
        if (grantSecret && grantMatches) {
          company = candidate;
          verifiedSource = namedSource;
          break;
        }
        if (intakeAuth && namedSource) continue; // flag on: the company secret is never tried for a named source
        const secret = (candidate.config as Record<string, any>)?.webhookSecret;
        if (!secret || typeof secret !== "string") continue;
        sawConfiguredSecret = true;
        if (signatureMatches(secret)) {
          company = candidate;
          break;
        }
      }
      if (!company) {
        // No candidate had a usable secret → misconfiguration (403);
        // otherwise the signature didn't match any candidate → 401.
        // ENT-07: a named source answers 401 whether or not a grant exists, so an
        // unauthenticated caller cannot probe which sources a company has granted.
        if (!sawConfiguredSecret && !namedSource) {
          res.status(403).json({ error: "Webhook secret not configured for this company" });
        } else {
          res.status(401).json({ error: "Invalid webhook signature" });
        }
        return;
      }

      // OTO-09 b: read what the provider signed before the replay marker is set, so a delivery that
      // is refused or ignored here can be sent again after the hook is fixed.
      let parsedBody: Record<string, unknown> = {};
      if (native && nativeMatch) {
        try {
          parsedBody = JSON.parse(rawBuffer.toString("utf8"));
        } catch {
          res.status(400).json({ error: "Webhook body is not valid JSON" });
          return;
        }
        if (parsedBody === null || typeof parsedBody !== "object") {
          res.status(400).json({ error: "Webhook body is not a JSON object" });
          return;
        }
        if (!namesEvent(nativeMatch.provider, event, req.headers, parsedBody)) {
          // GitHub's `ping`, or one hook URL receiving several events: accepted, starts nothing.
          logger.info({ companySlug, event, provider: nativeMatch.provider }, "Webhook event is not the one of this URL, ignored");
          res.json({ received: true, ignored: "event_mismatch", company: companySlug, event, triggeredRuns: [] });
          return;
        }
        const signedAt = signedTimeMs(native, parsedBody, Date.now());
        if (signedAt === null) {
          res.status(401).json({ error: "Webhook timestamp too old or invalid" });
          return;
        }
        ts = signedAt;
      }
      const proof = nativeMatch?.provider;
      const deliveryId = proof ? replayIdentity(proof, event, parsedBody, rawBuffer) : undefined;

      // FINDINGS H5 — replay deduplication WITHIN the 5-minute window.
      // The timestamp window alone lets a captured, validly-signed request
      // be re-sent unlimited times for up to 5 minutes, each replay
      // re-triggering every WEBHOOK pipeline and burning a quota unit.
      // SETNX a per-(company, signature) marker with a TTL that covers the
      // window; a second delivery with the same signature is a duplicate.
      // Fail-open if Redis is down — the HMAC + timestamp window remain the
      // security gate; this only prevents in-window duplicate side effects.
      try {
        let duplicate: boolean;
        if (proof) {
          const claim = await bounded(ReplayMarker.claim(redis, `wh:native:${company.id}:${deliveryId}`));
          if (claim === "busy") {
            // The first copy is still being handled and may yet fail: a 200 would end the retries.
            res.status(503).json({ error: "Webhook delivery is already being processed, retry later" });
            return;
          }
          duplicate = claim === "duplicate";
          if (claim instanceof ReplayMarker) marker = claim;
        } else {
          const dedupKey = `wh:replay:${company.id}:${crypto
            .createHash("sha256")
            .update(signature ?? "")
            .digest("hex")}`;
          duplicate = await bounded(redis.set(dedupKey, "1", "EX", 6 * 60, "NX")) === null;
        }
        if (duplicate) {
          logger.info({ companySlug, event }, "Webhook duplicate (replay within window) — skipped");
          res.json({ received: true, duplicate: true, company: companySlug, event, triggeredRuns: [] });
          return;
        }
      } catch {
        // OTO-09: with the origin gate on, an unchecked replay is refused (provider retries later).
        if (gate) {
          // Not awaited: the 503 must not wait on a slow DB while Redis is down.
          void prisma.activityLog.create({
            data: {
              tenantId: company.tenantId,
              actor: "webhook",
              action: "webhook.origin_gate",
              resource: "company",
              resourceId: company.id,
              details: { origin: originEvidence(event, ts, proof), refusedAll: "replay_check_unavailable" },
            },
          }).catch((auditErr: unknown) => logger.warn({ err: auditErr, companySlug, event }, "Webhook origin gate audit write failed"));
          res.status(503).json({ error: "Webhook replay check unavailable" });
          return;
        }
        /* Redis down — proceed; HMAC + timestamp window are the gate. */
      }

      // Signature verified — now safe to parse the JSON.
      if (!native && rawBuffer.length > 0) {
        try {
          parsedBody = JSON.parse(rawBuffer.toString("utf8"));
        } catch {
          res.status(400).json({ error: "Webhook body is not valid JSON" });
          return;
        }
      }

      const payloadSize = rawBuffer.length;
      logger.info({ companySlug, event, payloadSize }, "Webhook received");

      await prisma.activityLog.create({
        data: {
          tenantId: company.tenantId,
          actor: "webhook",
          action: `webhook.${event}`,
          resource: "company",
          resourceId: company.id,
          // ENT-07 b: a grant-verified delivery names its source, so a sender's switch to its
          // grant can be read back before activation (also with both flags off).
          details: { event, payloadSize, payloadKeys: native && Array.isArray(parsedBody) ? [] : Object.keys(parsedBody), ...(verifiedSource ? { intakeSource: verifiedSource } : {}), ...(proof ? { providerSignature: proof } : {}) },
        },
      });

      // Find pipelines with WEBHOOK trigger for this company
      const pipelines = await prisma.pipeline.findMany({
        where: {
          companyId: company.id,
          trigger: "WEBHOOK",
          enabled: true,
        },
      });

      const runs: string[] = [];
      // Runs whose enqueue reported a failure but that a worker took (or may take) anyway.
      const taken: string[] = [];
      let enqueueFailed = false;
      const refused: Array<{ pipelineId: string; reason: TriggerRefusal | IntakeRefusal | ProviderRefusal | "computer_task" }> = [];
      // KOD-13: deliveries the origin gate allowed for at least one pipeline (quota aside).
      let permitted = 0;

      for (const pipeline of pipelines) {
        // OTO-09 trigger origin gate: only declared events, never email-sourced content.
        if (gate) {
          const decision = decideTrigger(pipeline.config, event);
          if (!decision.allow) {
            refused.push({ pipelineId: pipeline.id, reason: decision.reason });
            continue;
          }
        }
        // ENT-07: an issue/chat intake pipeline runs only on its own source's grant (flag on), and a
        // grant-verified delivery starts only its own source's intake pipelines (always, ENT-07 b).
        if ((gate && intakeAuth) || verifiedSource) {
          const intake = decideIntake(pipeline.config, verifiedSource);
          if (!intake.allow) {
            refused.push({ pipelineId: pipeline.id, reason: intake.reason });
            continue;
          }
        }
        // OTO-09 b: a credential Stripe, Shopify or SendGrid issued starts only that provider's pipelines.
        if (nativeMatch?.credential === "provider" && !decideProvider(pipeline.config, nativeMatch.provider as StoredProvider)) {
          refused.push({ pipelineId: pipeline.id, reason: "provider_not_for_pipeline" });
          continue;
        }
        // KOD-02 (COMPUTER_TARGET, default OFF): a person chooses the computer of such a task; a delivery has nobody to ask.
        if (await onlyOnComputer(pipeline)) {
          refused.push({ pipelineId: pipeline.id, reason: "computer_task" });
          continue;
        }
        if (gate) permitted++;
        // Atomic quota claim before enqueue (ISS-010). If the tenant has no
        // remaining runs, skip this pipeline rather than enqueuing a run that
        // would just fail downstream — avoids polluting the run history with
        // quota-exceeded entries on every webhook delivery.
        const claim = await claimQuota(company.tenantId, "runs");
        if (!claim.claimed) {
          logger.warn(
            { pipelineId: pipeline.id, tenantId: company.tenantId, value: claim.value, limit: claim.limit },
            "Webhook trigger skipped — quota exhausted",
          );
          continue;
        }
        const claimedAt = Date.now();

        // Create a run for each matching pipeline. Cast on the JSON
        // column matches the rest of the codebase — Prisma's
        // InputJsonValue is more restrictive than Record<string,unknown>
        // and a structural cast keeps the field strongly-typed at the
        // boundary without leaking `any` upward.
        //
        // FINDINGS M3 — if run.create / enqueueRun throws AFTER the quota
        // was claimed, refund the claim so a flapping Redis/BullMQ enqueue
        // can't slowly drain the tenant's monthly run quota with no runs to
        // show for it. Skip the failed pipeline and keep processing the rest
        // rather than aborting the whole delivery.
        // OTO-09 c: the id is known before the insert, so an insert that was committed although its
        // reply was lost is closed below too; left PENDING, the sweeper would start it next to the retry's run.
        const runId = crypto.randomUUID();
        let inserting = false;
        let created = false;
        try {
          // OTO-09 b: the lasting marker is in place before anything can start; if it cannot be
          // written, this pipeline is not started.
          if (marker) await bounded(marker.starting());
          inserting = true;
          const run = await prisma.run.create({
            data: {
              id: runId,
              pipelineId: pipeline.id,
              status: "PENDING",
              trigger: `webhook:${event}`,
              input: { event, payload: parsedBody } as any,
              // Owner from the signature-verified company (no extra query).
              tenantId: company.tenantId,
              workspaceId: company.id,
            },
          });

          created = true;
          await enqueueRun(run.id);
          runs.push(run.id);
          startedAny = true;
          // Best effort: left in "starting", another copy gets 503 instead of "duplicate", never a second run.
          if (marker) await bounded(marker.done()).catch(() => undefined);

          logger.info(
            { pipelineId: pipeline.id, runId: run.id, event },
            "Webhook triggered pipeline run",
          );
          // ENT-06 e: the same record as a run started by hand. Best effort: the run is already on its way.
          await prisma.activityLog.create({ data: {
            tenantId: company.tenantId, actor: "webhook", action: "run.start", resource: "run", resourceId: run.id,
            details: { pipelineId: pipeline.id, trigger: `webhook:${event}`, quota: { value: claim.value, limit: claim.limit } },
          } }).catch((logErr) => logger.warn({ err: logErr, runId: run.id }, "Webhook: the run.start record could not be written (non-fatal)"));
        } catch (enqErr) {
          // BRA-P0-03e-b: enqueue patladıysa satır PENDING kalmasın; yoksa pending-sweeper >24 sa sonra
          // aynı koşu için ikinci kez iade eder. PENDING→FAILED CAS (jobs/start kalıbı). İade YALNIZ CAS
          // kazanıldıysa (count===1): CAS throw ederse satır PENDING kalır ve sweeper yönetir (iş
          // çalışırsa claim yerinde, 24 sa+ ise sweeper iade eder); count 0 → işçi aldı, iade yok.
          let refund = true;
          if (inserting) {
            try {
              // Bayrak açıkken `state` de FAILED + FAILED makbuzu (sweeper kalıbı); kapalıyken `state` adlandırılmaz.
              const dual = isJobStateDualWriteEnabled();
              const res = await prisma.run.updateMany({
                where: { id: runId, status: "PENDING", tenantId: company.tenantId },
                data: { status: "FAILED", ...(dual ? { state: "FAILED" as const } : {}), error: "enqueue_failed" },
              });
              // No row and no reply from the insert: nothing was created, the claim goes back.
              const closed = res.count === 1;
              refund = closed || !created;
              // BRA-219 (F4): this path is system-scoped (no tenant context), where tenantTx alone would pass
              // through unbound. runWithTenant binds the run's tenant so the receipt's raw run_steps read
              // runs with app.tenant_id set (the bare prisma never did).
              // The CAS already won here: a receipt-transaction failure must not flip `refund` (the run is
              // FAILED and the sweeper only handles PENDING, so the quota would never come back).
              if (closed && dual) {
                try {
                  await runWithTenant(company.tenantId, () => tenantTx((tx) => tryWriteReceipt(tx, runId, "FAILED", company.tenantId)));
                } catch (receiptErr) {
                  logger.warn({ err: receiptErr, runId }, "Webhook: receipt transaction failed after enqueue failure (non-fatal, quota still refunded)");
                }
              }
            } catch (markErr) {
              // Without a reply from the insert the run most likely does not exist (database down): the
              // delivery stays retryable, as before.
              refund = !created;
              logger.error({ err: markErr, runId, created }, "Webhook: marking run FAILED after enqueue failure failed — if the run exists, the sweeper owns it");
            }
          }
          // Ay sınırı: releaseQuota geçerli ayı düşer; claim başka aydaysa iade atlanır.
          if (refund && sameUtcMonth(claimedAt, Date.now())) await releaseQuota(company.tenantId, "runs");
          if (!refund) {
            taken.push(runId);
            startedAny = true;
            if (marker) await bounded(marker.done()).catch(() => undefined);
          } else enqueueFailed = true;
          logger.error(
            { err: enqErr, pipelineId: pipeline.id, tenantId: company.tenantId, refunded: refund },
            "Webhook run enqueue failed — pipeline skipped",
          );
        }
      }

      if (gate) {
        // Evidence of what the delivery proved (and did not: emailAuthenticated is always false).
        // Pipeline ids and reasons stay internal; the external sender sees only triggeredRuns.
        // Runs are already enqueued here: an audit write failure must not turn into a 500 (the
        // provider would retry and hit the replay marker), so it is logged instead.
        await prisma.activityLog.create({
          data: {
            tenantId: company.tenantId,
            actor: "webhook",
            action: "webhook.origin_gate",
            resource: "company",
            resourceId: company.id,
            details: {
              origin: originEvidence(event, ts, proof),
              triggeredRuns: runs,
              refused,
              // ENT-07: which credential verified the delivery (a source grant or the company secret).
              ...(intakeAuth || verifiedSource ? { intakeSource: verifiedSource ?? (nativeMatch?.credential === "provider" ? "provider_credential" : "company_secret") } : {}),
            },
          },
        }).catch((auditErr: unknown) => logger.warn({ err: auditErr, companySlug, event }, "Webhook origin gate audit write failed"));
        if (refused.length > 0) logger.info({ companySlug, event, refused }, "Webhook origin gate refused pipelines");
      } else if (refused.length > 0) {
        logger.info({ companySlug, event, refused }, "Webhook refused pipelines");
      }

      // KOD-13 (BRA-520): a permitted merged-PR delivery becomes a merge record; a permitted
      // simulated deployment_status is matched to it and written as a health record. Only
      // activity_log rows; nothing is deployed. Both flags must be on. Runs are already
      // enqueued, so a failure here is logged, not turned into a 500.
      if (gate && permitted > 0 && deployHealthCorrelationEnabled()) {
        try {
          await recordDeployHealth(prisma, {
            tenantId: company.tenantId,
            companyId: company.id,
            event,
            payload: parsedBody,
            signedAtMs: ts,
            proof: proof === "github" ? "github_signature" : verifiedSource ? "source_grant" : "company_signature",
            runIds: [...runs, ...taken],
            deliveryId,
          });
        } catch (healthErr) {
          logger.warn({ err: healthErr, companySlug, event }, "Webhook deploy health record failed");
        }
      }

      // OTO-09 b: a provider-native delivery that started nothing may be sent again. When the reason is
      // a failed enqueue the provider is told so (503); an exhausted quota or a refusal is final for
      // this attempt (200), and a redelivery after the fix is handled as new.
      if (marker && !startedAny) {
        await bounded(marker.drop()).catch(() => undefined);
        marker = null;
        if (enqueueFailed) {
          res.status(503).json({ error: "Webhook runs could not be started, retry later" });
          return;
        }
      }

      res.json({
        received: true,
        company: companySlug,
        event,
        triggeredRuns: runs,
      });
    } catch (err) {
      // If this fails too the marker expires by itself (after 5 minutes, or 72 h 10 min if a run was tried).
      if (marker && !startedAny) await bounded(marker.drop()).catch(() => undefined);
      next(err);
    }
  },
);

// ─── Webhook Template Marketplace Routes ────────────────────
// These are authenticated API routes, exported as a separate router
// and mounted at /api/v1/webhooks in the main app.

export const webhookTemplateRouter = Router();
webhookTemplateRouter.use(authMiddleware);

// GET /api/v1/webhooks/templates — List all templates (with optional ?category= filter)
webhookTemplateRouter.get("/templates", async (req, res, _next) => {
  const category = req.query.category as string | undefined;
  const templates = getWebhookTemplates(category);
  const categories = getWebhookTemplateCategories();

  res.json({
    templates: templates.map((t) => ({
      id: t.id,
      name: t.name,
      description: t.description,
      category: t.category,
      icon: t.icon,
      provider: t.provider,
      eventType: t.eventType,
      popularity: t.popularity,
    })),
    categories,
    total: templates.length,
  });
});

// GET /api/v1/webhooks/templates/:id — Get template detail with sample payload
webhookTemplateRouter.get("/templates/:id", async (req, res, next) => {
  try {
    const template = getWebhookTemplateById(req.params.id);
    if (!template) throw new AppError(404, "Webhook template not found");

    res.json(template);
  } catch (err) { next(err); }
});

// POST /api/v1/webhooks/templates/:id/install — Install a template for a company
webhookTemplateRouter.post("/templates/:id/install", async (req, res, next) => {
  try {
    const template = getWebhookTemplateById(req.params.id);
    if (!template) throw new AppError(404, "Webhook template not found");

    const { companyId, pipelineId } = req.body;
    if (!companyId || !pipelineId) {
      throw new AppError(400, "companyId and pipelineId are required");
    }

    // Verify company belongs to tenant
    const company = await prisma.company.findFirst({
      where: { id: companyId, ...memberCompany(req.auth!) },
    });
    if (!company) throw new AppError(404, "Company not found");

    // Verify pipeline belongs to company
    const pipeline = await prisma.pipeline.findFirst({
      where: { id: pipelineId, companyId: company.id },
    });
    if (!pipeline) throw new AppError(404, "Pipeline not found for this company");
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): arms the pipeline
    assertPlaybookEdit(pipeline.config, { trigger: "WEBHOOK" }); // EK1-08: a playbook runs only when started by hand

    // Generate a webhook secret for this installation
    const webhookSecret = crypto.randomBytes(32).toString("hex");

    // Update pipeline to be webhook-triggered with template config
    const change = {
      where: { id: pipeline.id },
      data: {
        trigger: "WEBHOOK" as const,
        enabled: true,
        config: {
          ...(pipeline.config as Record<string, any> ?? {}),
          webhookTemplate: {
            templateId: template.id,
            provider: template.provider,
            eventType: template.eventType,
            fieldMapping: template.fieldMapping,
            installedAt: new Date().toISOString(),
          },
        },
      },
    };
    if (policyEnabled()) {
      await tenantTx(async tx => {
        await checkScheduleEdit(tx, req.auth!, pipeline);
        await tx.pipeline.update(change);
      });
    } else await prisma.pipeline.update(change);

    // Store webhook secret in company config (merge with existing)
    // ENT-07: merge onto a fresh read with a compare-and-set, so an install never writes back a
    // stale copy of intakeSources (which would resurrect a revoked grant or drop a new one).
    // ENT-07 b: always, since grants can now be written while SOURCE_INTAKE_AUTH is off.
    let storedConfig: unknown = company.config;
    {
      let stored = false;
      for (let attempt = 0; attempt < 3 && !stored; attempt++) {
        const fresh = await prisma.company.findFirst({
          where: { id: company.id, tenantId: company.tenantId }, select: { config: true, updatedAt: true },
        });
        if (!fresh) throw new AppError(404, "Company not found");
        const written = await prisma.company.updateMany(configSwap(
          { id: company.id, tenantId: company.tenantId, ...fresh },
          { ...((fresh.config as Record<string, any>) ?? {}), webhookSecret },
        ));
        stored = written.count === 1;
        if (stored) storedConfig = fresh.config;
      }
      if (!stored) throw new AppError(409, "Company changed concurrently, retry");
    }

    // Build the webhook URL. Use the validated env.APP_URL (env.ts refuses
    // localhost / non-https values in production) rather than reading
    // process.env directly with a localhost:4000 fallback — that fallback
    // could otherwise leak into the customer's setup instructions on a
    // misconfigured deployment.
    // OTO-09 b: in the canonical form, the only one the route accepts (`orders/create` → `orders_create`).
    const webhookUrl = `${env.APP_URL}/hooks/${company.slug}/${canonicalEvent(template.eventType)}`;

    // ENT-07 b: the hint is given with the flag off too, so a sender can switch to its grant first.
    let intakeHint: { source: IntakeSourceId; header: "X-Webhook-Source"; granted: boolean } | undefined;
    {
      const [source, ...more] = intakeSourcesOf({
        webhookTemplate: { templateId: template.id, provider: template.provider, eventType: template.eventType },
      });
      // Email-capable channels stay refused by OTO-09 whatever the grant: no hint for them.
      const verdict = decideTrigger(
        { webhookTemplate: { templateId: template.id, provider: template.provider, eventType: template.eventType } },
        template.eventType,
      );
      const refusedAsEmail = !verdict.allow && verdict.reason === "email_origin_unverified";
      if (source && more.length === 0 && !refusedAsEmail) {
        intakeHint = { source, header: "X-Webhook-Source", granted: activeSourceSecret(storedConfig, source) !== undefined };
      }
    }

    // OTO-09 b: the provider can sign itself (accepted only while the origin gate is on). GitHub
    // takes our secret; the others issue one that an admin stores (provider-signatures routes).
    const providerId = template.provider.toLowerCase();
    const providerSignature = providerId === "github" || isStoredProvider(providerId)
      ? {
          provider: providerId as SignatureProvider,
          header: SIGNATURE_HEADERS[providerId as SignatureProvider],
          accepted: triggerOriginGateEnabled(),
          ...(isStoredProvider(providerId)
            ? { credentialStored: hasProviderCredential(storedConfig, providerId, template.eventType) }
            : {}),
        }
      : undefined;

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "webhook.template.install",
        resource: "pipeline",
        resourceId: pipeline.id,
        details: {
          templateId: template.id,
          templateName: template.name,
          provider: template.provider,
          companyId: company.id,
          pipelineId: pipeline.id,
        },
      },
    });

    logger.info(
      { templateId: template.id, companyId: company.id, pipelineId: pipeline.id },
      "Webhook template installed",
    );

    res.status(201).json({
      success: true,
      webhookUrl,
      webhookSecret,
      template: {
        id: template.id,
        name: template.name,
        provider: template.provider,
        eventType: template.eventType,
      },
      setupInstructions: template.setupInstructions,
      fieldMapping: template.fieldMapping,
      pipelineId: pipeline.id,
      // ENT-07: an issue/chat template is not started by webhookSecret once SOURCE_INTAKE_AUTH is on;
      // the source needs its own grant (POST /api/v1/webhooks/intake-sources/:source).
      ...(intakeHint ? { intakeSource: intakeHint } : {}),
      ...(providerSignature ? { providerSignature } : {}),
    });
  } catch (err) { next(err); }
});

// ─── ENT-07 · per-source intake grants ──────────────────────
// Admin-only (integration:credentials-manage) and company-member-scoped. ENT-07 b: they answer
// whatever SOURCE_INTAKE_AUTH says, so grants exist (and senders switch) before activation. A grant secret is returned once, on
// grant or rotation; list and audit never carry it. The write is a compare-and-set on
// Company.updatedAt so a concurrent grant/revoke cannot be silently lost.

async function intakeCompany(req: import("express").Request) {
  const companyId = typeof req.body?.companyId === "string" ? req.body.companyId
    : typeof req.query.companyId === "string" ? req.query.companyId : undefined;
  if (!companyId) throw new AppError(400, "companyId is required");
  const company = await prisma.company.findFirst({ where: { id: companyId, ...memberCompany(req.auth!) } });
  if (!company) throw new AppError(404, "Company not found");
  return company;
}

function intakeSourceParam(req: import("express").Request): IntakeSourceId {
  const source = req.params.source;
  if (!isIntakeSourceId(source)) throw new AppError(404, "Unknown intake source");
  return source;
}

/**
 * ENT-07 c (gap 10): compare-and-set on Company.config that also holds within one millisecond.
 * Comparing the config itself catches another writer that landed on the same `updatedAt`; moving
 * `updatedAt` at least 1 ms forward makes a writer that read the old row (company PATCH, budget)
 * lose its own `updatedAt` comparison.
 */
function configSwap(read: { id: string; tenantId: string; updatedAt: Date; config: unknown }, config: Record<string, unknown>) {
  return {
    where: {
      id: read.id, tenantId: read.tenantId, updatedAt: read.updatedAt,
      config: { equals: read.config === null ? Prisma.JsonNull : (read.config as Prisma.InputJsonValue) },
    },
    data: { config: config as Prisma.InputJsonValue, updatedAt: new Date(Math.max(Date.now(), read.updatedAt.getTime() + 1)) },
  };
}

async function writeIntakeConfig(
  company: { id: string; tenantId: string; updatedAt: Date; config: unknown },
  config: Record<string, unknown>,
  actor: string,
  action: "webhook.intake_source.grant" | "webhook.intake_source.revoke" | "webhook.provider_signature.set" | "webhook.provider_signature.revoke",
  source: IntakeSourceId | CredentialSlot,
) {
  return tenantTx(async (tx) => {
    const written = await tx.company.updateMany(configSwap(company, config));
    if (written.count !== 1) return false;
    await tx.activityLog.create({
      data: {
        tenantId: company.tenantId,
        actor,
        action,
        resource: "company",
        resourceId: company.id,
        details: { source, companyId: company.id },
      },
    });
    return true;
  });
}

// GET /api/v1/webhooks/intake-sources?companyId= — grants without secrets
webhookTemplateRouter.get(
  "/intake-sources", requirePermission("integration:credentials-manage"),
  async (req, res, next) => {
    try {
      const company = await intakeCompany(req);
      res.json({ companyId: company.id, sources: describeGrants(company.config) });
    } catch (err) { next(err); }
  },
);

// POST /api/v1/webhooks/intake-sources/:source { companyId } — grant or rotate; secret returned once
webhookTemplateRouter.post(
  "/intake-sources/:source", requirePermission("integration:credentials-manage"),
  async (req, res, next) => {
    try {
      const source = intakeSourceParam(req);
      const company = await intakeCompany(req);
      const { config, secret } = withGrant(company.config, source, req.auth!.userId, new Date());
      if (!await writeIntakeConfig(company, config, req.auth!.userId, "webhook.intake_source.grant", source)) {
        throw new AppError(409, "Company changed concurrently, retry");
      }
      res.status(201).json({ source, secret, header: "X-Webhook-Source" });
    } catch (err) { next(err); }
  },
);

// POST /api/v1/webhooks/intake-sources/:source/revoke { companyId } — effective on the next delivery
webhookTemplateRouter.post(
  "/intake-sources/:source/revoke", requirePermission("integration:credentials-manage"),
  async (req, res, next) => {
    try {
      const source = intakeSourceParam(req);
      const company = await intakeCompany(req);
      const config = withRevokedGrant(company.config, source, req.auth!.userId, new Date());
      if (!config) throw new AppError(404, "No active grant for this source");
      if (!await writeIntakeConfig(company, config, req.auth!.userId, "webhook.intake_source.revoke", source)) {
        throw new AppError(409, "Company changed concurrently, retry");
      }
      res.json({ source, revoked: true });
    } catch (err) { next(err); }
  },
);

// ─── OTO-09 b · provider-issued signing credentials ─────────
// Same authority and write path as the intake grants. The admin pastes what the provider shows
// (Stripe endpoint secret, Shopify webhook secret, SendGrid public key); it is sealed at rest and
// never returned. Storing one starts nothing while TRIGGER_ORIGIN_GATE is off.

function storedProviderParam(req: import("express").Request): { provider: StoredProvider; slot: CredentialSlot } {
  const provider = req.params.provider;
  if (!isStoredProvider(provider)) throw new AppError(404, "Unknown signature provider");
  const slot = credentialSlot(provider, req.body?.event);
  if (!slot) throw new AppError(400, "event is a Stripe event name and only valid for stripe");
  return { provider, slot };
}

// GET /api/v1/webhooks/provider-signatures?companyId= — configured providers, no credentials
webhookTemplateRouter.get(
  "/provider-signatures", requirePermission("integration:credentials-manage"),
  async (req, res, next) => {
    try {
      const company = await intakeCompany(req);
      res.json({ companyId: company.id, providers: describeProviderSignatures(company.config) });
    } catch (err) { next(err); }
  },
);

// POST /api/v1/webhooks/provider-signatures/:provider { companyId, credential, event? } — set or replace.
// Stripe issues one secret per endpoint: `event` keeps one credential for each hook URL.
webhookTemplateRouter.post(
  "/provider-signatures/:provider", requirePermission("integration:credentials-manage"),
  async (req, res, next) => {
    try {
      const { provider, slot } = storedProviderParam(req);
      const credential = parseProviderCredential(provider, req.body?.credential);
      if (!credential) throw new AppError(400, "credential does not look like one this provider issues");
      const company = await intakeCompany(req);
      const config = withProviderCredential(company, slot, credential, req.auth!.userId, new Date());
      if (!config) throw new AppError(409, "Too many stored webhook credentials for this company");
      if (!await writeIntakeConfig(company, config, req.auth!.userId, "webhook.provider_signature.set", slot)) {
        throw new AppError(409, "Company changed concurrently, retry");
      }
      res.status(201).json({ provider, header: SIGNATURE_HEADERS[provider], active: true });
    } catch (err) { next(err); }
  },
);

// POST /api/v1/webhooks/provider-signatures/:provider/revoke { companyId, event? } — effective on the next delivery
webhookTemplateRouter.post(
  "/provider-signatures/:provider/revoke", requirePermission("integration:credentials-manage"),
  async (req, res, next) => {
    try {
      const { provider, slot } = storedProviderParam(req);
      const company = await intakeCompany(req);
      const config = withRevokedProviderCredential(company.config, slot, req.auth!.userId, new Date());
      if (!config) throw new AppError(404, "No active credential for this provider");
      if (!await writeIntakeConfig(company, config, req.auth!.userId, "webhook.provider_signature.revoke", slot)) {
        throw new AppError(409, "Company changed concurrently, retry");
      }
      res.json({ provider, revoked: true });
    } catch (err) { next(err); }
  },
);
