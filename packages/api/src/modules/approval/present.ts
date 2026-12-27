/** The rows of approvals as a person sees them: used by the list and by the opening of one card (open-ended.ts). */
import { isPermissionQuestion, permissionAsker, PERMISSION_QUESTION } from "./open-gate";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { toPublicCompany } from "../company/redact";
import { outsideAskOf, withOutsideAsk } from "../external/outside-ask-text";
import { reviewFor } from "../external/n8n-approval";
import { ENROLL_TOOL, enrollmentCards } from "../outreach/approval-card";
import { type ApprovalArtifact, artifactFromDraft, extractArtifactFromInput } from "./artifact";
import { withApprovalDetails } from "./details";
import { canonicalize } from "./exact-action";
import { type APPROVAL_LIST_SELECT, askedAgainOf, goneOf, kindOf, projectApprovalRow, withEscapeDisplay, withWait, withWholeQuestion } from "./list-select";
import { stepAgentsNow } from "./step-card";

const isEnrollment = (a: { metadata: unknown }) => (a.metadata as { toolName?: unknown } | null)?.toolName === ENROLL_TOOL;

/**
 * Feature D5: attach the reviewable draft/content artifact to each approval so
 * the queue card can show the actual work product (email subject+body, post
 * text) instead of a one-line description. Spend-only approvals (ad_spend) get
 * `artifact: null` and render exactly as before.
 *
 * Resolution order, cheapest first:
 *   1. The pending tool input (`metadata.input`) — the content the agent is
 *      asking to act on, already tenant-scoped via the approval lookup.
 *   2. The `drafts` table — if the run that owns this approval produced drafts,
 *      surface the most recent one (tenant-scoped through the run's company).
 *      Nothing ties that draft to the approval, so it carries `guessed: true`.
 */
async function attachArtifacts<T extends { id: string; runId: string; status: string; metadata: unknown; run: { pipeline: { company: { id: string } } } | null }>(
  approvals: T[],
  tenantId: string,
): Promise<Array<T & { artifact: ApprovalArtifact | null }>> {
  // First pass: try the tool input — no extra query needed.
  const enrolling = approvals.filter(isEnrollment);
  const cards = enrolling.length > 0 ? await enrollmentCards(tenantId, enrolling.map((a) => ({
    companyId: a.run?.pipeline.company.id, input: (a.metadata as { input?: unknown }).input,
  }))) : [];
  const out = approvals.map((a) => {
    const meta =
      a.metadata && typeof a.metadata === "object" && !Array.isArray(a.metadata)
        ? (a.metadata as Record<string, unknown>)
        : {};
    const card = isEnrollment(a) ? cards[enrolling.indexOf(a)] ?? null : null;
    // A change after the decision says nothing about what the person decided on.
    const artifact = isEnrollment(a) ? (card?.changed && a.status !== "PENDING" ? null : card) : extractArtifactFromInput(meta.input);
    return { approval: a, artifact, runId: a.runId };
  });

  // Second pass: for approvals with no inline content, look up a draft created
  // in the same run's company. Batched by company so N approvals = ≤1 query
  // per distinct company, never one-per-approval.
  // AJS-09: an approval of a stage is about this run's own work, so the newest draft of the company is never its content.
  const isStage = (a: { metadata?: unknown }) => !!(a.metadata as { stage?: unknown } | null | undefined)?.stage;
  const needsDraft = out.filter((o) => !o.artifact && !isEnrollment(o.approval) && !isStage(o.approval) && !outsideAskOf(o.approval.metadata)); // its mails are never some other draft
  if (needsDraft.length > 0) {
    const runIds = [...new Set(needsDraft.map((o) => o.runId))];
    const runs = await prisma.run.findMany({
      where: { id: { in: runIds }, pipeline: { company: { tenantId } } },
      select: { id: true, pipeline: { select: { companyId: true } }, createdAt: true },
    });
    const runToCompany = new Map(runs.map((r) => [r.id, r.pipeline.companyId]));

    // The lookup depends only on the company, so it runs once per distinct company
    // (approvals of the same company share the answer); each query is its own
    // RLS-bound transaction, so one per approval was an N+1 on the connection pool.
    const draftByCompany = new Map<string, Promise<Parameters<typeof artifactFromDraft>[0] | null>>();
    for (const o of needsDraft) {
      const companyId = runToCompany.get(o.runId);
      if (!companyId) continue;
      // Most recent pending/approved draft for this company is the best guess at
      // "the content this approval is about". Tenant isolation holds because the
      // company was reached only through this tenant's run.
      let pending = draftByCompany.get(companyId);
      if (!pending) {
        pending = prisma.draft.findFirst({
          where: { companyId, company: { tenantId }, status: { in: ["PENDING", "APPROVED"] } },
          orderBy: { createdAt: "desc" },
          select: { type: true, title: true, channel: true, content: true },
        });
        draftByCompany.set(companyId, pending);
      }
      const draft = await pending;
      const artifact = draft && artifactFromDraft(draft);
      if (artifact) o.artifact = { ...artifact, guessed: true };
    }
  }

  return out.map((o) => ({ ...o.approval, artifact: o.artifact }));
}

export type ListedApproval = Prisma.ApprovalGetPayload<{ select: typeof APPROVAL_LIST_SELECT }>;

export async function presentApprovals(rows: ListedApproval[], actor: { tenantId: string; userId: string }, { expired = false } = {}) {
  // BRA-SEC-01: strip Company.config secrets (webhookSecret etc.) from the nested company.
  const safe = rows.map((ap) => ({
    ...ap,
    ...(ap.type === "EXTERNAL_CONTROL" && ap.status === "PENDING" && reviewFor(ap, actor.userId)
      ? { controlReview: reviewFor(ap, actor.userId) } : {}),
    ...(expired ? { status: "EXPIRED" as const } : {}),
    run: ap.run && {
      ...ap.run,
      pipeline: ap.run.pipeline && { ...ap.run.pipeline, company: toPublicCompany(ap.run.pipeline.company) },
    },
  }));
  // artifact ham metadata'dan çıkarılır, sonra metadata yalnız toolName'e indirilir (BRA-P0-04h).
  const shown = (await attachArtifacts(safe, actor.tenantId)).map(withApprovalDetails).map(withEscapeDisplay).map(withWholeQuestion).map(withOutsideAsk).map(projectApprovalRow);
  const agents = await stepAgentsNow(prisma, actor.tenantId, rows);
  return shown.map(({ actionHash, ...row }, i) => withWait({
    ...row, ...kindOf(rows[i]!), ...goneOf(rows[i]!), ...askedAgainOf(rows[i]!), ...(row.openEnded && row.status === "PENDING" ? { shown: shownDigest(row, actionHash, agents.get(row.id)), ...siteOf(rows[i]!, actor.userId) } : {}),
  }));
}

/** A site question that waits: where it can be allowed, and whether this person is the one who is asked. The site is not named: it is that person's matter. */
function siteOf(row: ListedApproval, userId: string): { siteQuestion?: { surface: string; mine: boolean } } {
  if (!isPermissionQuestion(row)) return {};
  const { choice } = (row.metadata as Record<string, { choice?: { surface?: unknown } } | null>)[PERMISSION_QUESTION] ?? {};
  return { siteQuestion: { surface: String(choice?.surface ?? ""), mine: permissionAsker(row) === userId } };
}

/** What a person saw, as one value. Another value: the card reads differently now, or stands for another action. */
function shownDigest(row: Record<string, unknown>, actionHash: string | null, agent?: string): string {
  const { type, description, amountUsd, details, artifact, additionalText, outsideAsk, metadata } = row;
  // A draft that is only the newest of the company is not part of what is approved, and every client says so or leaves it out:
  // another one makes nobody read this card again.
  const own = (artifact as ApprovalArtifact | null)?.guessed ? null : artifact;
  // Through JSON first: an amount is a Decimal here and a string for the clients.
  const plain: unknown = JSON.parse(JSON.stringify({ type, description, amountUsd, details, artifact: own, additionalText, outsideAsk, metadata, agent }));
  return createHash("sha256").update(canonicalize(["approval-shown.v1", actionHash, plain])).digest("hex");
}
