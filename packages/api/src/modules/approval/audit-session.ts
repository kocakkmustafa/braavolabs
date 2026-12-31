// ONY-13: the single decision file for a decision made without a signed proof on a paired phone (audit-export.md, "Decisions of
// a session"). Needs APPROVAL_SESSION_STAMP. Same access as the signed file: the person who decided, nobody else.
import { z } from "zod";
import type { Request } from "express";
import { prisma } from "../../lib/db";
import { memberCompany } from "../../lib/company-scope";
import { type AppRole, roleCan } from "../../lib/rbac";
import { currentTenantId } from "../../lib/tenant-context";
import { hash, hex } from "./audit-export-csv";
import { sessionStampEnabled } from "./decision-session";

const header = "format,selection,tenant,actor,channel,signed,device,session,run,approval,time_ms,decision,previous,chain\r\n";
const row = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  status: z.enum(["APPROVED", "REJECTED"]),
  decidedAt: z.date(),
  decidedChannel: z.enum(["desktop", "cli", "phone", "watch"]).nullable(),
  decidedClientId: z.string().min(1).nullable(),
  decidedFrom: z.enum(["phone", "web"]).nullable(),
  decidedSession: hex.nullable(),
});
export type SessionDecision = z.input<typeof row>;

/** Fixed words and hashes only: no name, no raw id, nothing that a spreadsheet could read as a formula. */
export function sessionCsv(actor: { tenantId: string; userId: string }, value: unknown, challenge: string): string {
  const r = row.parse(value);
  const seed = hash("braavo.audit.session.csv.v1\n" + hex.parse(challenge) + "\n" + header);
  const ref = (kind: string, id: string) => "ref_" + hash(JSON.stringify(["braavo.audit.session.v1", kind, actor.tenantId, id])).slice(0, 32);
  const signed = r.decidedChannel !== null;
  const cells = ["braavo_session_v1", "single", ref("tenant", actor.tenantId), ref("actor", actor.userId),
    r.decidedChannel ?? r.decidedFrom ?? "unknown", signed ? "signed" : "not_signed",
    signed && r.decidedClientId ? ref("device", r.decidedClientId) : "none",
    !signed && r.decidedSession ? ref("session", r.decidedSession) : "none",
    ref("run", r.runId), ref("approval", r.id), "ms_" + r.decidedAt.getTime(), r.status, "sha256_" + seed].join(",");
  return header + cells + ",sha256_" + hash(cells) + "\r\n";
}

/** Null: not this person's decision, not decided, or the switch is off. The caller answers all of them the same way. */
export async function sessionDecisionCsv(req: Request, input: { approvalId: string; challenge: string }): Promise<string | null> {
  const actor = req.auth;
  if (!sessionStampEnabled() || !actor || !roleCan(actor.role as AppRole, "approval:decide") ||
      currentTenantId() !== actor.tenantId || !req.is("application/json")) return null;
  const { tenantId, userId } = actor;
  const found = await prisma.approval.findFirst({
    where: { id: input.approvalId, decidedBy: userId, status: { in: ["APPROVED", "REJECTED"] }, decidedAt: { not: null },
      run: { pipeline: { company: memberCompany({ tenantId, userId }) } } },
    select: { id: true, runId: true, status: true, decidedAt: true, decidedChannel: true, decidedClientId: true,
      decidedFrom: true, decidedSession: true },
  });
  return found && sessionCsv({ tenantId, userId }, found, input.challenge);
}
