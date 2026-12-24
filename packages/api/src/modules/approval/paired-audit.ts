import { z } from "zod";
import type { Request } from "express";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { type AppRole, roleCan } from "../../lib/rbac";
import { auditedDecision } from "../device-pairing/decision-receipt";
import { isExactActionApprovalEnabled } from "./exact-action";

// Keep the lookup ID out of access-log URLs.
const lookup = z.strictObject({ approvalId: z.string().regex(/^p16_[a-f0-9-]{36}$/) });

// One independent transaction per authenticated lookup. Never accept a caller's
// transaction (which might still be deciding), actor override or receipt body.
export async function readPairedAudit(req: Request, transaction?: AuthorityTransaction) {
  const actor = req.auth;
  const target = lookup.safeParse(req.body).data?.approvalId;
  if (!transaction || process.env.PAIRED_PHONE_DECISIONS !== "true" || !isExactActionApprovalEnabled() ||
      !actor || !roleCan(actor.role as AppRole, "approval:decide") || currentTenantId() !== actor.tenantId ||
      !target || !req.is("application/json") || Object.keys(req.query).length !== 0) return null;

  const rows = await transaction(tx => tx.$queryRaw<{ receipt: unknown }[]>`
    SELECT public.read_paired_receipt(${actor.tenantId}, ${target}, ${actor.userId}) AS receipt`);
  return rows.length === 1 ? auditedDecision.safeParse(rows[0]?.receipt).data ?? null : null;
}
