// BRA-476 EK2-03. The ordered-rules verdict for one platform MCP tool, built
// only from server state in one tenant transaction: the ENT-01 restriction
// snapshot (issuer baseline, binding restriction, the account's stored rule)
// and the ONY-06 durable policy epoch as the policy revision. Read-only. Never
// a grant, a dispatch token or an approval: desktop and CLI pin both revisions
// and refuse to act when either moves or the two reads disagree. The run path
// (tool-authority.ts pinRunTool) and the decision on a card (ordered-card.ts)
// ask the same function. See ordered-verdict.md.
import type { Prisma } from "@prisma/client";
import { AppError } from "../../middleware/error";
import { query } from "../marketplace/authority-target";
import { evaluateOrderedRules } from "./ordered-rules";
import { currentPolicyRevision, mandatoryFloor } from "./scoped-policy";

export const ORDERED_VERDICT_VERSION = "ordered-verdict.v1";
type Tx = Prisma.TransactionClient;
type Detail = import("../marketplace/tool-authority").RestrictionDetail;
type Snapshot = { authorizationRevision: string; effective: string };
const unavailable = () => new AppError(404, "Tool authority unavailable");

/** ORDERED_RULES_READ (OFF): the run path and the decision on a connector card ask the verdict too. */
export const orderedRulesOn = () => process.env.ORDERED_RULES_READ === "true";

/** The snapshot was overtaken by a commit. Prisma wraps a raw-query conflict as P2010 with the SQLSTATE in meta.code. */
export function overtaken(error: unknown): boolean {
  const e = error as { code?: string; meta?: { code?: string } } | null;
  return e?.code === "P2034" || (e?.code === "P2010" && (e.meta?.code === "40001" || e.meta?.code === "40P01"));
}

const ATTEMPTS = 8;
/** Short and growing, with chance in it: rides out a bulk edit, about one second in all. No transaction is open meanwhile. */
const pause = (attempt: number) => new Promise(done => setTimeout(done, attempt * (20 + Math.random() * 30)));
/**
 * One repeatable-read tenant transaction, started again when it was overtaken. The epoch is one row per tenant, so an edit of
 * any agent or member ends a read in progress; every attempt reads everything anew, nothing is carried over. After the last
 * attempt the database's own error stands: callers refuse.
 */
export async function orderedRead<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const { tenantTx } = await import("../../lib/db");
  for (let attempt = 1; ; attempt++) {
    try {
      return await tenantTx(fn, { isolationLevel: "RepeatableRead" });
    } catch (error) {
      if (attempt >= ATTEMPTS || !overtaken(error)) throw error;
    }
    await pause(attempt);
  }
}

// The account's stored rule. "allow" only means inherit: it never relaxes a floor.
const effects: Record<string, "inherit" | "require-approval" | "deny"> = {
  allow: "inherit", ask: "require-approval", deny: "deny",
};

/** Pure: the verdict for a server-resolved snapshot and epoch. Unknown or
 * missing inputs deny. The result is never weaker than the snapshot. */
export function orderedVerdict(
  scope: { tenantId: string; accountId: string; agentId: string; installationId: string; toolName: string },
  snapshot: Snapshot, detail: Detail, policyRevision: string | null,
): "deny" | "require-approval" {
  if (!policyRevision || !/^[1-9][0-9]{0,18}$/.test(policyRevision)) return "deny";
  const { tenantId, accountId: userId, agentId, installationId, toolName } = scope;
  const binding = { tenantId, userId, agentId, installationId, authorizationRevision: snapshot.authorizationRevision, policyRevision };
  const pref = detail.preference;
  const effect = pref ? effects[pref.mode] : undefined;
  if (pref && !effect) return "deny";
  const rules = pref && effect ? [{ id: pref.revision, toolName, effect, revoked: false }] : [];
  const ordered = evaluateOrderedRules(detail.baseline, detail.restriction,
    { ...binding, toolName, runnable: [toolName], status: "active" },
    { version: 1, ...binding, rules });
  const result = mandatoryFloor(snapshot.effective, ordered);
  return result === "deny" ? "deny" : "require-approval";
}

type Target = { tenantId: string; accountId: string; companyId: string; agentId: string; installationId: string; toolName: string };

/** The verdict beside the restriction it was built on, so a reader can check that it is not the weaker of the two. */
export async function orderedPartsIn(tx: Tx, target: Target) {
  const { orderedRestrictionSource } = await import("../marketplace/tool-authority");
  // Authority rows are read first, then the share-locked epoch (writer lock order).
  const { snapshot, detail } = await orderedRestrictionSource(tx, target);
  const policyRevision = await currentPolicyRevision(tx, target.tenantId);
  if (!policyRevision) throw unavailable();
  return {
    restriction: { baseline: snapshot.baseline, effective: snapshot.effective },
    verdict: {
      version: ORDERED_VERDICT_VERSION, ...target,
      authorizationRevision: snapshot.authorizationRevision, policyRevision,
      effect: orderedVerdict(target, snapshot, detail, policyRevision),
    },
  };
}

export async function orderedVerdictIn(tx: Tx, target: Target) {
  return (await orderedPartsIn(tx, target)).verdict;
}

export async function readOrderedVerdict(actor: { tenantId: string; userId: string }, params: unknown) {
  if (process.env.MCP_AUTHORITY_READ !== "true" || !orderedRulesOn()) throw unavailable();
  const parsed = query.safeParse(params);
  if (!parsed.success) throw unavailable();
  const { tenantId, userId: accountId } = actor;
  return orderedRead(tx => orderedVerdictIn(tx, { ...parsed.data, tenantId, accountId })).catch(error => {
    // Still overtaken after the last attempt: the client must read again, never reuse.
    if (overtaken(error)) throw new AppError(409, "Refresh tool authority");
    throw error;
  });
}
