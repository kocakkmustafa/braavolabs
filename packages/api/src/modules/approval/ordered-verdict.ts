// BRA-476 EK2-03. The ordered-rules verdict for one platform MCP tool, built
// only from server state in one tenant transaction: the ENT-01 restriction
// snapshot (issuer baseline, binding restriction, the account's stored rule)
// and the ONY-06 durable policy epoch as the policy revision. Read-only. Never
// a grant, a dispatch token or an approval: desktop and CLI pin both revisions
// and refuse to act when either moves or the two reads disagree.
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

export async function orderedVerdictIn(tx: Tx, target: {
  tenantId: string; accountId: string; companyId: string; agentId: string; installationId: string; toolName: string;
}) {
  const { orderedRestrictionSource } = await import("../marketplace/tool-authority");
  // Authority rows are read first, then the share-locked epoch (writer lock order).
  const { snapshot, detail } = await orderedRestrictionSource(tx, target);
  const policyRevision = await currentPolicyRevision(tx, target.tenantId);
  if (!policyRevision) throw unavailable();
  return {
    version: ORDERED_VERDICT_VERSION, ...target,
    authorizationRevision: snapshot.authorizationRevision, policyRevision,
    effect: orderedVerdict(target, snapshot, detail, policyRevision),
  };
}

export async function readOrderedVerdict(actor: { tenantId: string; userId: string }, params: unknown) {
  if (process.env.MCP_AUTHORITY_READ !== "true" || process.env.ORDERED_RULES_READ !== "true") throw unavailable();
  const parsed = query.safeParse(params);
  if (!parsed.success) throw unavailable();
  const { tenantId, userId: accountId } = actor;
  const { tenantTx } = await import("../../lib/db");
  return tenantTx(tx => orderedVerdictIn(tx, { ...parsed.data, tenantId, accountId }), { isolationLevel: "RepeatableRead" })
    .catch(error => {
      // A concurrent policy change: the client must read again, never reuse.
      // Prisma wraps a raw-query conflict as P2010 with the SQLSTATE in meta.code.
      if (error?.code === "P2034" ||
          (error?.code === "P2010" && (error.meta?.code === "40001" || error.meta?.code === "40P01"))) {
        throw new AppError(409, "Refresh tool authority");
      }
      throw error;
    });
}
