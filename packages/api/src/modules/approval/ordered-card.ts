// BRA-476 EK2-03. The ordered rules for one waiting connector card: is the call
// behind it still allowed to ask? The target comes from the scope the executor
// stamped on the card and from the person who started the run, never from the
// caller. Read-only; a card that passes is still checked by the run path before
// anything is sent (tool-authority.ts pinRunTool).
import type { Prisma } from "@prisma/client";
import { AppError } from "../../middleware/error";
import { memberCompany } from "../../lib/company-scope";
import { id } from "../marketplace/authority-target";
import { orderedPartsIn, orderedRead, orderedRulesOn, overtaken } from "./ordered-verdict";

export const ORDERED_CARD_VERSION = "ordered-card.v1";
/** The refusal of an approval, for clients that show their own words. */
export const ORDERED_RULES_REFUSED = "ORDERED_RULES_REFUSED";
export const ORDERED_RULES_BUSY = "ORDERED_RULES_BUSY";

type Card = { id: string; runId: string; metadata: unknown };
type OrderedCard = { version: typeof ORDERED_CARD_VERSION; approvalId: string; toolName: string } & (
  | { state: "current"; effect: "require-approval" | "deny"; baseline: string; restriction: string; authorizationRevision: string; policyRevision: string }
  /** The authority the card was asked under is gone or another one now: this card can never run. */
  | { state: "changed"; effect: "deny" }
);

const unavailable = () => new AppError(404, "Approval rules unavailable");
const meta = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The scope of a connector card ("mcp-ask.v1", tool-executor.ts); undefined for any other card, null when it cannot be read. */
export function cardScope(metadata: unknown) {
  const { mcpAskScope: raw, toolName } = meta(metadata);
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || typeof toolName !== "string") return null;
  try {
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list) || list[0] !== "mcp-ask.v1") return null;
    const [, agentId, companyId, , installationId, authorizationRevision] = list as string[];
    if (![agentId, companyId, installationId, authorizationRevision].every(value => id.safeParse(value).success)) return null;
    return { agentId, companyId, installationId, toolName, authorizationRevision };
  } catch {
    return null;
  }
}

/** The person who started the run, while it is still theirs. */
async function starterOf(tx: Prisma.TransactionClient, tenantId: string, runId: string, companyId: string): Promise<string | null> {
  const run = await tx.run.findFirst({
    where: { id: runId, tenantId, pipeline: { companyId, company: { tenantId } } },
    select: { ownerUserId: true, mcpActor: { select: { tenantId: true, userId: true } } },
  });
  const accountId = run?.mcpActor?.userId;
  return accountId && run.mcpActor?.tenantId === tenantId && accountId === run.ownerUserId ? accountId : null;
}

async function evaluate(tenantId: string, card: Card): Promise<OrderedCard> {
  const scope = cardScope(card.metadata);
  const toolName = String(meta(card.metadata).toolName ?? "");
  const changed: OrderedCard = { version: ORDERED_CARD_VERSION, approvalId: card.id, toolName, state: "changed", effect: "deny" };
  if (!scope) return changed;
  return orderedRead(async tx => {
    const { authorizationRevision: asked, ...target } = scope;
    const accountId = await starterOf(tx, tenantId, card.runId, scope.companyId);
    if (!accountId) return changed;
    try {
      const { restriction, verdict } = await orderedPartsIn(tx, { ...target, tenantId, accountId });
      if (verdict.authorizationRevision !== asked) return changed;
      return {
        version: ORDERED_CARD_VERSION, approvalId: card.id, toolName, state: "current", effect: verdict.effect,
        baseline: restriction.baseline, restriction: restriction.effective,
        authorizationRevision: verdict.authorizationRevision, policyRevision: verdict.policyRevision,
      };
    } catch (error) {
      // No live grant for this target any more. Everything else (a database error, an overtaken read) is not an answer.
      if (error instanceof AppError && error.statusCode === 404) return changed;
      throw error;
    }
  });
}

/** One waiting card of a company the caller belongs to. */
export async function readOrderedCard(actor: { tenantId: string; userId: string }, approvalId: string): Promise<OrderedCard> {
  if (process.env.MCP_AUTHORITY_READ !== "true" || !orderedRulesOn() || !id.safeParse(approvalId).success) throw unavailable();
  const { prisma } = await import("../../lib/db");
  const { tenantId } = actor;
  const card = await prisma.approval.findFirst({
    where: { id: approvalId, tenantId, status: "PENDING", run: { tenantId, pipeline: { company: memberCompany(actor) } } },
    select: { id: true, runId: true, metadata: true },
  });
  if (!card || cardScope(card.metadata) === undefined) throw unavailable();
  return evaluate(tenantId, card).catch(error => {
    if (overtaken(error)) throw new AppError(409, "Refresh approval rules");
    throw error;
  });
}

/**
 * Is the permission this connector card was asked under still the one that holds? It lives for minutes, and a renewed one is
 * another one, so a card that waited longer can never run (recheckRunTool): a yes to it would do nothing. True for other cards.
 */
export async function permissionStands(tx: Prisma.TransactionClient, tenantId: string, card: Card): Promise<boolean> {
  const scope = cardScope(card.metadata);
  if (scope === undefined) return true;
  if (!scope || process.env.MCP_RUN_AUTHORITY !== "true") return false;
  const { authorizationRevision: asked, ...target } = scope;
  const accountId = await starterOf(tx, tenantId, card.runId, scope.companyId);
  if (!accountId) return false;
  try {
    const { orderedRestrictionSource } = await import("../marketplace/tool-authority");
    const { snapshot } = await orderedRestrictionSource(tx, { ...target, tenantId, accountId });
    return snapshot.effective === "require-approval" && snapshot.authorizationRevision === asked;
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 404) return false;
    throw error;
  }
}

/** Before an approval is written. Cards of other kinds pass; a connector card passes only when the rules let it ask now. */
export async function requireOrderedCard(tenantId: string, card: Card): Promise<void> {
  if ((!orderedRulesOn() && process.env.MCP_RUN_AUTHORITY !== "true") || cardScope(card.metadata) === undefined) return;
  if (!orderedRulesOn()) {
    const { tenantTx } = await import("../../lib/db");
    if (await tenantTx(tx => permissionStands(tx, tenantId, card), { isolationLevel: "RepeatableRead" })) return;
    throw new AppError(403, "The permission this call was asked under is over; it was not approved. Reject it instead.", undefined, ORDERED_RULES_REFUSED);
  }
  const { effect } = await evaluate(tenantId, card).catch(error => {
    if (overtaken(error)) throw new AppError(503, "The workspace rules are being changed; nothing was approved. Try again.", undefined, ORDERED_RULES_BUSY);
    throw error;
  });
  if (effect !== "require-approval") {
    throw new AppError(403, "The workspace rules do not allow this call any more; it was not approved. Reject it instead.", undefined, ORDERED_RULES_REFUSED);
  }
}
