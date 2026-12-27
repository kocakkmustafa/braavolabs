/**
 * BRA-P0-05 — Exact-action approval (ADR-0002).
 *
 * An approval is a one-shot grant for ONE concrete action, not a standing
 * permission for "this run". The grant is bound to:
 *   - tenant + run           (a grant cannot cross tenants or runs)
 *   - the action itself      (type, tool, canonical input, amount) via a hash
 *   - a random single-use nonce
 *   - an expiry
 * and is spent atomically (compare-and-set on `consumed_at`). A changed draft
 * hashes differently, so an old approval cannot authorise it; a replayed or
 * double-fired request finds the grant already consumed.
 *
 * Fail-closed throughout: any missing binding (no nonce, no hash, no expiry,
 * no tenant), any mismatch, an expired or already-consumed grant → rejected.
 * Legacy approvals (columns NULL) are never consumable as a grant.
 *
 * EXACT_ACTION_APPROVAL (default OFF, literal "true" only, read at call time —
 * same convention as JOB_STATE_DUAL_WRITE): while off, nothing stamps or
 * consumes grants and the SPEND gate behaves exactly as before. This module
 * has no side effects on import.
 */
import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { approvalsWait } from "./wait-switch";
import { closeFallen, deciderStands, type Decided, type RightReader } from "./decider-right";
import { hasGate } from "./open-gate";

/** Only the literal string "true" enables exact-action approvals. */
export function isExactActionApprovalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.EXACT_ACTION_APPROVAL === "true";
}

/** Bump when the hashed shape changes; old hashes then never match (fail-closed). */
export const ACTION_HASH_VERSION = 1;

/** A grant lives 24h unless the caller passes another TTL. */
export const DEFAULT_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * BRA-227 PR-4a (A3): an APPROVED grant may be USED only within this long after its decision (`decided_at`), whatever its
 * 24 h expiry says: `decidedAt + 30:00 <= now` is refused (exactly 30:00 is refused). Paid reservations use the database clock in their
 * transaction. Free tools and steps read the database clock after finding a candidate. The window is an EXPLICIT option of `evaluateGrant` / `consumeGrant` (`useWindow`): callers pass it ON only while
 * EXACT_ACTION_APPROVAL is on (the paid path always does). This module is ALSO reached with that flag off (the step gate, STEP_APPROVAL_GATE):
 * there `useWindow: false` keeps the legacy behaviour (24 h validity, an empty decision time accepted).
 */
export const GRANT_USE_WINDOW_MS = 30 * 60 * 1000;

/** A decision time more than this far AHEAD of `now` is not believable (clock skew allowance) → refused. */
export const GRANT_DECIDED_AT_MAX_FUTURE_MS = 5 * 60 * 1000;

export interface ExactAction {
  tenantId: string;
  runId: string;
  type: string;
  toolName: string;
  /** The tool input exactly as it will be executed (already tenant-scoped). */
  input: unknown;
  amountUsd: number | null;
}

/**
 * Deterministic JSON: object keys sorted at every depth, `undefined` object
 * members dropped (like JSON.stringify), `undefined`/functions/symbols/BigInt
 * rejected inside arrays and at the top level instead of silently becoming
 * `null`. Non-finite numbers throw: they would stringify to `null` and let two
 * different actions share a hash.
 */
export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalize: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((v) => canonicalize(v)).join(",")}]`;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        // Date / Map / Set / class instances would stringify to "{}" and let two
        // different actions share a hash. Tool input is JSON, so plain objects only.
        throw new TypeError("canonicalize: only plain objects are hashable");
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalize: unsupported ${typeof value}`);
  }
}

/** `v1:<sha256 hex>` over the canonical action. Throws on un-hashable input. */
export function computeActionHash(action: ExactAction): string {
  const body = canonicalAction(action);
  return `v${ACTION_HASH_VERSION}:${createHash("sha256").update(body).digest("hex")}`;
}

export function canonicalAction(action: ExactAction): string {
  return canonicalize({
    v: ACTION_HASH_VERSION,
    tenantId: action.tenantId,
    runId: action.runId,
    type: action.type,
    toolName: action.toolName,
    input: action.input === undefined ? null : action.input,
    amountUsd: action.amountUsd,
  });
}

/** 192 random bits, URL-safe. */
export function generateNonce(): string {
  return randomBytes(24).toString("base64url");
}

export interface ApprovalStamp {
  tenantId: string;
  nonce: string;
  actionHash: string;
  expiresAt: Date;
}

/** The columns to add to a new PENDING approval so it can later become a grant. */
export function buildApprovalStamp(
  action: ExactAction,
  now: Date = new Date(),
  ttlMs: number = DEFAULT_GRANT_TTL_MS,
): ApprovalStamp {
  return {
    tenantId: action.tenantId,
    nonce: generateNonce(),
    actionHash: computeActionHash(action),
    expiresAt: new Date(now.getTime() + ttlMs),
  };
}

/** The stamp of a card a run waits for: with APPROVALS_WAIT it has no end, the time to use it starts with the yes. */
export function waitingStamp(action: ExactAction): Omit<ApprovalStamp, "expiresAt"> & { expiresAt: Date | null; openEnded?: true } {
  const stamp = buildApprovalStamp(action);
  return approvalsWait() ? { ...stamp, expiresAt: null, openEnded: true } : stamp;
}

export type GrantRejection =
  | "not_exact_action" // legacy row: no nonce / hash / tenant / expiry
  | "not_approved"
  | "already_consumed"
  | "tenant_mismatch"
  | "run_mismatch"
  | "hash_mismatch"
  | "expired"
  | "expired_use_window" // A3: decided more than GRANT_USE_WINDOW_MS ago (the call must be asked again)
  | "decision_time_invalid" // A3: decision time empty / unreadable / too far in the future
  | "decider_lost_right" // the person who said yes may not say it any more (decider-right.ts): asked again
  | "no_grant"; // nothing matched at all

export interface GrantRow extends Decided {
  runId: string;
  tenantId: string | null;
  status: string;
  nonce: string | null;
  actionHash: string | null;
  expiresAt: Date | null;
  consumedAt: Date | null;
  /** Waited without an end (APPROVALS_WAIT): its yes is always bound to the use window. */
  openEnded?: boolean;
}

export interface ExpectedGrant {
  tenantId: string;
  runId: string;
  actionHash: string;
  /** ONY-07: a paid call without its own approval id spends only a grant that one of these run step rows asked for. */
  paidSteps?: readonly string[];
}

/**
 * Cards that name one of these steps (`metadata.paidAgentStep`, stamped by the executor), or no step at all: a card from before
 * the stamp, or from a caller without a step, belongs to the whole run as it always did. No steps = no filter.
 */
export function paidStepWhere(steps: readonly string[] | undefined) {
  if (!steps) return {};
  const named = (equals: string | typeof Prisma.DbNull) => ({ metadata: { path: ["paidAgentStep"], equals } });
  return { OR: [...steps.map(named), named(Prisma.DbNull)] };
}

function assertWindowOption(opts: unknown): void {
  if (!opts || typeof (opts as { useWindow?: unknown }).useWindow !== "boolean") {
    throw new TypeError("evaluateGrant / consumeGrant: the `useWindow` option (boolean) is required");
  }
}

/** Pure check of one approval row against the action about to run. */
export function evaluateGrant(
  row: GrantRow,
  expected: ExpectedGrant,
  now: Date = new Date(),
  // REQUIRED, no default (PR-4b): the caller says whether the 30-minute use window applies. The type requires it; test files are outside tsc,
  // so a missing or non-boolean value also throws at run time (a forgotten option must be loud, not silently strict or silently off).
  opts: { useWindow: boolean },
): { ok: true } | { ok: false; reason: GrantRejection } {
  assertWindowOption(opts);
  if (!row.nonce || !row.actionHash || !row.tenantId || !row.expiresAt) {
    return { ok: false, reason: "not_exact_action" };
  }
  if (row.tenantId !== expected.tenantId) return { ok: false, reason: "tenant_mismatch" };
  if (row.runId !== expected.runId) return { ok: false, reason: "run_mismatch" };
  if (row.status !== "APPROVED") return { ok: false, reason: "not_approved" };
  if (row.consumedAt) return { ok: false, reason: "already_consumed" };
  if (row.actionHash !== expected.actionHash) return { ok: false, reason: "hash_mismatch" };
  if (row.expiresAt.getTime() <= now.getTime()) return { ok: false, reason: "expired" };
  if (opts.useWindow === false && row.openEnded !== true) return { ok: true };
  // A3: the use window. Anything that is not a real decision time refuses (fail closed).
  const decided = row.decidedAt;
  if (!(decided instanceof Date) || !Number.isFinite(decided.getTime())) return { ok: false, reason: "decision_time_invalid" };
  if (decided.getTime() - now.getTime() > GRANT_DECIDED_AT_MAX_FUTURE_MS) return { ok: false, reason: "decision_time_invalid" };
  if (decided.getTime() + GRANT_USE_WINDOW_MS <= now.getTime()) return { ok: false, reason: "expired_use_window" };
  return { ok: true };
}

/**
 * The slice of a Prisma client (plain, extended or transaction) the consume path
 * needs — structural so the extended `prisma` export, a `tenantTx` transaction
 * and a test fake all fit. Args are loosely typed on purpose; callers build them
 * inline in this file only.
 */
export interface GrantClient extends RightReader {
  approval: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    findMany(args: any): PromiseLike<Array<GrantRow & { id: string }>>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    updateMany(args: any): PromiseLike<{ count: number }>;
  };
}

// Paired decisions never authorize generic execution. Escape SQL LIKE's
// underscore and filter before the candidate limit so ordinary grants survive.
const ordinaryOnly = { NOT: { id: { startsWith: "p16\\_" } } };

/** Only a failure before the claim. A failed CAS or audit write is never retryable on this signal. */
export class GrantClockUnavailable extends Error {}

/**
 * Spend one matching grant. Reads candidate rows scoped by tenant + run +
 * action hash, re-checks each in `evaluateGrant`, then claims it with a
 * scalar compare-and-set (`id` + `nonce` + still APPROVED + not consumed), so
 * two concurrent callers can never both win the same grant. Callers run the
 * side effect only when `ok`.
 *
 * `lapsed` names the yeses of people who may not give them any more. The caller
 * closes them (`closeFallen`) in the transaction that asks again.
 */
export async function consumeGrant(
  client: GrantClient,
  expected: ExpectedGrant,
  clock: Date | (() => Promise<Date>),
  opts: { approvalId?: string; useWindow: boolean },
): Promise<{ ok: true; approvalId: string } | { ok: false; reason: GrantRejection; lapsed?: string[] }> {
  assertWindowOption(opts); // before any database read
  // A4: a replay names ITS OWN approval. Then only that row is looked at (by id, tenant and run) and `evaluateGrant` judges it
  // against the action hash: an id that belongs to a grant for another action is refused, never swapped for another grant.
  const byId = opts.approvalId !== undefined;
  if (opts.approvalId?.startsWith("p16_")) return { ok: false, reason: "no_grant" };
  const found = await client.approval.findMany({
    where: byId
      ? { id: opts.approvalId, runId: expected.runId, tenantId: expected.tenantId }
      : {
          ...ordinaryOnly,
          runId: expected.runId,
          tenantId: expected.tenantId,
          actionHash: expected.actionHash,
          status: "APPROVED",
          consumedAt: null,
          ...paidStepWhere(expected.paidSteps),
        },
    orderBy: { decidedAt: "asc" },
    take: 5,
  });
  const candidates = byId ? found.filter((r) => r.id === opts.approvalId) : found;

  if (candidates.length === 0) return { ok: false, reason: "no_grant" };
  let now: Date;
  try {
    now = typeof clock === "function" ? await clock() : clock;
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("Invalid clock");
  } catch {
    throw new GrantClockUnavailable("Approval timing unavailable");
  }

  let lastReason: GrantRejection = "no_grant";
  const lapsed: string[] = [];
  for (const row of candidates) {
    const verdict = evaluateGrant(row, expected, now, { useWindow: opts.useWindow });
    if (!verdict.ok) {
      lastReason = verdict.reason;
      // Its time ran out while another call of the turn was asked again. A replay names this row: if its yes had fallen
      // before, it is asked again as well, not dropped.
      if (byId && (lastReason === "expired" || lastReason === "expired_use_window") && !await deciderStands(client, row, expected)) lapsed.push(row.id);
      continue;
    }
    if (!await deciderStands(client, row, expected)) {
      lapsed.push(row.id);
      continue;
    }
    // Scalar-only where: the CAS must be a single atomic UPDATE.
    const claim = await client.approval.updateMany({
      where: { id: row.id, nonce: row.nonce!, status: "APPROVED", consumedAt: null },
      // Free tool replays compare consumedAt to execution.at on the worker.
      // Preserve that clock pair. Only the eligibility check above needs DB time.
      // Paid reservations pass a fixed transaction timestamp for both checks and writes.
      data: { consumedAt: typeof clock === "function" ? new Date() : now },
    });
    if (claim.count === 1) {
      // Another person's yes for the same action is used: the fallen one must not wait for its giver to come back.
      if (lapsed.length) await closeFallen(client as unknown as Prisma.TransactionClient, expected, lapsed);
      return { ok: true, approvalId: row.id };
    }
    lastReason = "already_consumed";
  }
  if (lapsed.length) return { ok: false, reason: "decider_lost_right", lapsed };
  return { ok: false, reason: lastReason };
}

/**
 * PR-4a: a cheap, lock-free "is there anything to spend at all" probe (an APPROVED, unconsumed grant for this action; with an
 * approval id: that approval row). It does NOT judge the grant (no clock, no window): the authoritative check is `consumeGrant`
 * inside the reservation transaction. It only decides whether that transaction is worth opening (no candidate → card / replay refused).
 */
export async function hasGrantCandidate(client: Pick<GrantClient, "approval">, expected: ExpectedGrant, approvalId?: string): Promise<boolean> {
  if (approvalId?.startsWith("p16_")) return false;
  const rows = await client.approval.findMany({
    where:
      approvalId !== undefined
        ? { id: approvalId, runId: expected.runId, tenantId: expected.tenantId }
        : { ...ordinaryOnly, runId: expected.runId, tenantId: expected.tenantId, actionHash: expected.actionHash, status: "APPROVED", consumedAt: null, ...paidStepWhere(expected.paidSteps) },
    take: 1,
  });
  return (approvalId !== undefined ? rows.filter((r) => r.id === approvalId) : rows).length > 0;
}

/** The pending approvals that must be decided before a run may go back to RUNNING. */
export const OPEN_APPROVAL_STATUS = "PENDING" as const;

/**
 * HANDOFF approvals are a takeover PROPOSAL on a FAILED run, not a gate on an
 * action: the operator may legitimately choose another provider via
 * /continue instead of deciding the proposal (expiry-cron.ts says as much).
 * They therefore do not count as "open" for the bypass guard.
 */
export const NON_GATING_APPROVAL_TYPE = "HANDOFF" as const;

/**
 * Bypass guard (BRA-P0-05, "onay atlama açığı"): `/resume`, `/handoff` →
 * `/continue` flip a run to RUNNING without anyone deciding the approval the
 * run is waiting on. True when the run still has an undecided approval —
 * fail-closed: an approval past `expiresAt` that the expiry cron has not yet
 * flipped still counts as open.
 */
export async function hasOpenApproval(
  client: {
    approval: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      findFirst(args: any): PromiseLike<{ id: string } | null>;
    };
  },
  runId: string,
  tenantId?: string,
): Promise<boolean> {
  return hasGate(client, { runId, ...(tenantId ? { tenantId } : {}), status: OPEN_APPROVAL_STATUS, type: { not: NON_GATING_APPROVAL_TYPE } });
}
