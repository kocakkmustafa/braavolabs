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

/**
 * OTO-02: a control answered with the key of the paired phone carries no channel itself. The phone signed a grant of its own, and
 * the decision's activity row, written in the same transaction, names it (phone-control.ts, recordPhoneControl). The newest
 * decision counts: a control can wait again after a yes. Null: that cannot be told any more, and then there is no file.
 */
async function controlProof(actor: { tenantId: string; userId: string }, control: { id: string; status: string; decidedAt: Date | null }) {
  const { tenantId, userId } = actor;
  const last = await prisma.activityLog.findFirst({
    where: { tenantId, resource: "approval", resourceId: control.id, action: { in: ["approval.approved", "approval.rejected"] } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { actor: true, action: true, details: true },
  });
  if (!last || last.actor !== userId || last.action !== `approval.${control.status.toLowerCase()}`) return null;
  const details = z.object({ phoneApprovalId: z.string().startsWith("p16_").optional() }).safeParse(last.details).data;
  if (!details) return null;
  if (!details.phoneApprovalId) return {};
  const grant = await prisma.approval.findFirst({
    where: { id: details.phoneApprovalId, tenantId, decidedBy: userId, status: control.status as "APPROVED" | "REJECTED",
      decidedChannel: { not: null }, decidedClientId: { not: null },
      // A yes is spent by the control in the same moment; a no is never spent.
      consumedAt: control.status === "APPROVED" ? control.decidedAt : null },
    select: { decidedChannel: true, decidedClientId: true },
  });
  return grant && { ...grant, decidedFrom: null, decidedSession: null };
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
    select: { id: true, runId: true, type: true, status: true, decidedAt: true, decidedChannel: true, decidedClientId: true,
      decidedFrom: true, decidedSession: true },
  });
  if (!found) return null;
  const proof = found.type === "EXTERNAL_CONTROL" && !found.decidedChannel && !found.decidedFrom ? await controlProof(actor, found) : {};
  return proof && sessionCsv({ tenantId, userId }, { ...found, ...proof }, input.challenge);
}
