/**
 * KOD-13 (BRA-520) — match a permitted simulated deployment event to the post-merge record
 * and write a health record. No deployment is ever performed here.
 *
 * Behind DEPLOY_HEALTH_CORRELATION (default OFF) and only while the OTO-09 trigger origin
 * gate (TRIGGER_ORIGIN_GATE) is on: a delivery is "permitted" only when it passed signature,
 * window and replay checks and the origin gate allowed it for at least one pipeline that
 * declared the event. With either flag off nothing in this file runs.
 *
 * Two kinds of permitted delivery are read (GitHub payload shapes):
 *  - `pull_request` with action `closed` and `merged: true` → a merge record
 *    (activity_log `deploy_health.merge_record`): repository, merge commit SHA, PR number.
 *  - `deployment_status` → a deployment observation. Only events carrying the explicit
 *    simulation marker `deployment.payload.braavo_simulation === true` are correlated; any
 *    other deployment event is recorded as refused (`live_deployment_not_accepted`).
 *    The correlation matches the company's first merge record with the same repository
 *    and SHA, requires the deployment to be delivered after the merge and within the
 *    window, and writes the outcome (activity_log `deploy_health.record`).
 *
 * Times come from the signed time of each delivery: X-Webhook-Timestamp (accepted within ±5
 * minutes of server time), or, when GitHub signed the delivery itself (KOD-13 b), the time GitHub
 * wrote into the signed body. The post-merge window starts at `pull_request.merged_at` when that
 * is earlier than the delivery, so a redelivery can never restart it: `merged_at` can only move
 * the start back, never forward.
 *
 * Limits, stated plainly: each record names its `proof`. `github_signature` means the body
 * verified under X-Hub-Signature-256 with the secret the company gave GitHub: GitHub, or someone
 * else holding that secret (it is usually the company secret, so any relay), sent exactly this.
 * `company_signature` means a relay holding the
 * company secret said so. Neither proves that a deployment happened. The simulation marker is a
 * label, not proof; it only decides that this item never treats an event as a live deployment.
 */
import type { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { deployHealthProbeEnabled, probeDeployment, type ProbeDb } from "./deploy-probe";
import { canonicalEvent } from "./trigger-origin";

export const deployHealthCorrelationEnabled = (): boolean => process.env.DEPLOY_HEALTH_CORRELATION === "true";

/** A deployment observed more than this long after the merge is not "post-merge health" of it. */
export const POST_MERGE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How far back merge records are read (window plus one hour, so a deployment just past the
 * window is reported `stale`, not `no_merge_record`). Bounds the activity_log scan to a time
 * range of the tenant's rows (tenant_id, created_at index).
 */
export const MERGE_LOOKBACK_MS = POST_MERGE_WINDOW_MS + 60 * 60 * 1000;

// Not `webhook.*`: the router already writes `webhook.${event}` for every delivery and the route
// accepts `_`, so `/hooks/<slug>/deploy_health` could otherwise forge a row with this action.
export const MERGE_RECORD_ACTION = "deploy_health.merge_record";
export const DEPLOY_HEALTH_ACTION = "deploy_health.record";

/** How far a signed time may lie ahead of our clock, so a row is never older than this before it. */
const SIGNED_TIME_SKEW_MS = 5 * 60 * 1000;

export const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const REPO_RE = /^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/;
const MAX_TEXT = 200;

export type MergeRecord = {
  kind: "merge";
  repository: string;
  mergeCommitSha: string;
  prNumber: number;
  baseRef: string | null;
  mergedAtMs: number;
};

export type DeploymentHealthState = "healthy" | "unhealthy" | "pending" | "unknown";

export type DeploymentObservation = {
  kind: "deployment";
  repository: string;
  sha: string;
  deploymentId: string;
  environment: string | null;
  state: string;
  simulated: boolean;
};

export type HealthDelivery = MergeRecord | DeploymentObservation;

export type CorrelationOutcome =
  | DeploymentHealthState
  | "no_merge_record"
  | "deploy_before_merge"
  | "stale"
  | "live_deployment_not_accepted";

export type StoredMerge = {
  id: string;
  prNumber: number;
  /** Start of the post-merge window: `merged_at`, or the delivery's signed time when that is earlier. */
  startedAtMs: number;
};

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const text = (v: unknown): string | null => (typeof v === "string" && v.length > 0 && v.length <= MAX_TEXT ? v : null);

function repositoryOf(payload: Record<string, unknown>): string | null {
  const name = text(asRecord(payload.repository)?.full_name)?.toLowerCase() ?? null;
  return name && REPO_RE.test(name) ? name : null;
}

function shaOf(v: unknown): string | null {
  const s = typeof v === "string" ? v.toLowerCase() : null;
  return s && SHA_RE.test(s) ? s : null;
}

/**
 * Read a permitted delivery as a merge record or a deployment observation. Anything else
 * (other events, an unmerged PR, malformed or missing fields) is null: nothing is recorded.
 */
export function readHealthDelivery(event: string, payload: unknown): HealthDelivery | null {
  const body = asRecord(payload);
  if (!body) return null;
  const ev = canonicalEvent(event);

  if (ev === "pull_request") {
    if (body.action !== "closed") return null;
    const pr = asRecord(body.pull_request);
    if (!pr || pr.merged !== true) return null;
    const repository = repositoryOf(body);
    const mergeCommitSha = shaOf(pr.merge_commit_sha);
    const prNumber = typeof body.number === "number" ? body.number : pr.number;
    const mergedAtMs = typeof pr.merged_at === "string" ? Date.parse(pr.merged_at) : NaN;
    if (!repository || !mergeCommitSha || !Number.isFinite(mergedAtMs)) return null;
    if (typeof prNumber !== "number" || !Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
    return {
      kind: "merge",
      repository,
      mergeCommitSha,
      prNumber,
      baseRef: text(asRecord(pr.base)?.ref),
      mergedAtMs,
    };
  }

  if (ev === "deployment_status") {
    const deployment = asRecord(body.deployment);
    const status = asRecord(body.deployment_status);
    if (!deployment || !status) return null;
    const repository = repositoryOf(body);
    const sha = shaOf(deployment.sha);
    const rawId = deployment.id;
    const deploymentId = typeof rawId === "number" && Number.isSafeInteger(rawId) ? String(rawId) : text(rawId);
    const state = text(status.state)?.toLowerCase() ?? null;
    if (!repository || !sha || !deploymentId || !state) return null;
    return {
      kind: "deployment",
      repository,
      sha,
      deploymentId,
      environment: text(deployment.environment),
      state,
      simulated: asRecord(deployment.payload)?.braavo_simulation === true,
    };
  }

  return null;
}

/** GitHub deployment_status states → health. Anything unrecognised is unknown, never healthy. */
export function healthOfState(state: string): DeploymentHealthState {
  switch (state) {
    case "success":
      return "healthy";
    case "failure":
    case "error":
      return "unhealthy";
    case "pending":
    case "queued":
    case "in_progress":
      return "pending";
    default:
      return "unknown";
  }
}

/** Decide the health record for one deployment observation against its merge record (if any). */
export function correlate(deploy: DeploymentObservation, merge: StoredMerge | null, deliveredAtMs: number): CorrelationOutcome {
  if (!deploy.simulated) return "live_deployment_not_accepted";
  if (!merge) return "no_merge_record";
  if (deliveredAtMs < merge.startedAtMs) return "deploy_before_merge";
  if (deliveredAtMs - merge.startedAtMs > POST_MERGE_WINDOW_MS) return "stale";
  return healthOfState(deploy.state);
}

/** The slice of the Prisma client used here (the route passes `prisma`; tests pass a fake). */
export type DeployHealthDb = { activityLog: Pick<typeof prisma.activityLog, "create" | "findFirst"> } & Partial<Pick<ProbeDb, "company">>;

export type DeployHealthContext = {
  tenantId: string;
  companyId: string;
  event: string;
  payload: unknown;
  /** Verified signed time of this delivery (see the header). */
  signedAtMs: number;
  /** Which signature verified it. */
  proof: DeliveryProof;
  /**
   * Runs this delivery started: the agent work that decides about it. The link is the record's
   * only claim; what a run decided stays in the run and its approvals.
   */
  runIds: readonly string[];
  /** Set for a provider-native delivery: one that started nothing can be sent again, its record is written once. */
  deliveryId?: string;
};

/** `source_grant`: our own scheme, signed with a source's intake grant (ENT-07) instead of the company secret. */
export type DeliveryProof = "github_signature" | "company_signature" | "source_grant";

export type DeployHealthResult =
  | { recorded: "none" | "health_duplicate" }
  | { recorded: "merge" | "merge_duplicate" | "merge_too_old"; repository: string; mergeCommitSha: string }
  /** `probe` settles when the look at the service is written; the caller does not wait for it. */
  | { recorded: "health"; outcome: CorrelationOutcome; mergeRecordId: string | null; probe?: Promise<void> };

function storedMergeOf(row: { id: string; details: unknown } | null): StoredMerge | null {
  if (!row) return null;
  const d = asRecord(row.details);
  const signedAtMs = d?.signedAtMs;
  const prNumber = d?.prNumber;
  if (typeof signedAtMs !== "number" || !Number.isFinite(signedAtMs)) return null;
  if (typeof prNumber !== "number") return null;
  const mergedAtMs = typeof d?.mergedAtMs === "number" ? d.mergedAtMs : signedAtMs;
  return { id: row.id, prNumber, startedAtMs: Math.min(signedAtMs, mergedAtMs) };
}

/**
 * The company's FIRST merge record for this repository and SHA inside the lookback range.
 * The lookup is bounded on purpose (deploy-health.md, Load); a redelivery that arrives after it
 * is not stored at all, because its `merged_at` is then older than the lookback.
 */
async function findMerge(db: DeployHealthDb, ctx: DeployHealthContext, repository: string, sha: string) {
  return db.activityLog.findFirst({
    where: {
      tenantId: ctx.tenantId,
      createdAt: { gte: new Date(ctx.signedAtMs - MERGE_LOOKBACK_MS) },
      resourceId: ctx.companyId,
      action: MERGE_RECORD_ACTION,
      AND: [{ details: { path: ["mergeCommitSha"], equals: sha } }, { details: { path: ["repository"], equals: repository } }],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, details: true },
  });
}

/**
 * Record a permitted delivery. The caller has already checked both flags and that the origin
 * gate allowed the event for at least one pipeline. Only activity_log rows are written.
 */
export async function recordDeployHealth(db: DeployHealthDb, ctx: DeployHealthContext): Promise<DeployHealthResult> {
  const delivery = readHealthDelivery(ctx.event, ctx.payload);
  if (!delivery) return { recorded: "none" };

  if (delivery.kind === "merge") {
    // Nothing can be matched to a merge this old, and storing it again would look like a new one.
    if (ctx.signedAtMs - delivery.mergedAtMs > MERGE_LOOKBACK_MS) {
      return { recorded: "merge_too_old", repository: delivery.repository, mergeCommitSha: delivery.mergeCommitSha };
    }
    // One merge record per repository and SHA in the lookback range (a concurrent duplicate can
    // still slip in; the lookup then takes the first, so the window is anchored to the earliest).
    if (await findMerge(db, ctx, delivery.repository, delivery.mergeCommitSha)) {
      return { recorded: "merge_duplicate", repository: delivery.repository, mergeCommitSha: delivery.mergeCommitSha };
    }
    await db.activityLog.create({
      data: {
        tenantId: ctx.tenantId,
        actor: "webhook",
        action: MERGE_RECORD_ACTION,
        resource: "company",
        resourceId: ctx.companyId,
        details: {
          repository: delivery.repository,
          mergeCommitSha: delivery.mergeCommitSha,
          prNumber: delivery.prNumber,
          baseRef: delivery.baseRef,
          mergedAtMs: delivery.mergedAtMs,
          signedAtMs: ctx.signedAtMs,
          proof: ctx.proof,
          runIds: [...ctx.runIds],
        },
      },
    });
    return { recorded: "merge", repository: delivery.repository, mergeCommitSha: delivery.mergeCommitSha };
  }

  if (ctx.deliveryId && await db.activityLog.findFirst({
    where: {
      tenantId: ctx.tenantId,
      createdAt: { gte: new Date(ctx.signedAtMs - SIGNED_TIME_SKEW_MS) },
      resourceId: ctx.companyId,
      action: DEPLOY_HEALTH_ACTION,
      details: { path: ["deliveryId"], equals: ctx.deliveryId },
    },
    select: { id: true },
  })) return { recorded: "health_duplicate" };

  // Only a simulated deployment is looked up; a live one is refused without reading merges.
  const merge = delivery.simulated ? storedMergeOf(await findMerge(db, ctx, delivery.repository, delivery.sha)) : null;

  const outcome = correlate(delivery, merge, ctx.signedAtMs);
  const row = await db.activityLog.create({
    data: {
      tenantId: ctx.tenantId,
      actor: "webhook",
      action: DEPLOY_HEALTH_ACTION,
      resource: "company",
      resourceId: ctx.companyId,
      details: {
        outcome,
        repository: delivery.repository,
        sha: delivery.sha,
        deploymentId: delivery.deploymentId,
        environment: delivery.environment,
        state: delivery.state,
        simulated: delivery.simulated,
        liveDeployment: false,
        mergeRecordId: merge?.id ?? null,
        prNumber: merge?.prNumber ?? null,
        mergedAtMs: merge?.startedAtMs ?? null,
        deliveredAtMs: ctx.signedAtMs,
        proof: ctx.proof,
        runIds: [...ctx.runIds],
        ...(ctx.deliveryId ? { deliveryId: ctx.deliveryId } : {}),
      },
    },
  });
  // Only a simulated deployment that matched its merge can be `healthy`, so only that one is looked at.
  const probe = outcome === "healthy" && deployHealthProbeEnabled() && db.company && row?.id
    ? probeDeployment(db as unknown as ProbeDb, { tenantId: ctx.tenantId, companyId: ctx.companyId, recordId: row.id, environment: delivery.environment })
        .catch((err: unknown) => logger.warn({ err, companyId: ctx.companyId }, "Deploy health probe failed"))
    : undefined;
  return { recorded: "health", outcome, mergeRecordId: merge?.id ?? null, ...(probe ? { probe } : {}) };
}
