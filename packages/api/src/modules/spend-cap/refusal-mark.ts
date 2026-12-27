// A record beside a refusal text that is used for more than one reason: the text stays as it is, the activity log says which
// reason it was. Written only then, so an ordinary refusal adds no row. Read for the run page and a research session.
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { afterWork, mayHaveMark, refusalReason, thrownReason, type RefusalMark, type RefusalReason } from "./refusal-reason";

export const REFUSAL_MARK_ACTION = "run.refusal_reason";
/** Written by the governance engine; `finalCheck` in its details = after the work was done. */
const FINAL_CHECK_ACTION = "governance.job_budget";
const MARKS_READ = 200;

export type MarkedAt = Readonly<{ tenantId: string; resource: "run" | "research_session"; resourceId: string; stepId?: string }>;

/** Never throws: without the record a client says what the text alone says. */
export async function markRefusal(at: MarkedAt, text: string, reason: RefusalReason): Promise<void> {
  try {
    await prisma.activityLog.create({ data: { tenantId: at.tenantId, actor: "system", action: REFUSAL_MARK_ACTION, resource: at.resource, resourceId: at.resourceId,
      details: { ...(at.stepId ? { stepId: at.stepId } : {}), text: text.slice(0, 300), code: reason.code, params: { ...reason.params } } } });
  } catch (err) {
    logger.warn({ resource: at.resource, resourceId: at.resourceId, code: reason.code, err }, "refusal reason could not be recorded");
  }
}

/** The code of a thrown refusal whose text alone would say less, recorded beside it; null when the text says it all. */
export async function markThrown(at: MarkedAt, err: unknown): Promise<RefusalReason | null> {
  const reason = thrownReason(err);
  const text = err instanceof Error ? err.message : String(err);
  if (!reason || JSON.stringify(reason) === JSON.stringify(refusalReason(text))) return null;
  await markRefusal(at, text, reason);
  return reason;
}

/** The records beside these texts; nothing is read when none of the texts needs one. Never throws. */
export async function readRefusalMarks(at: MarkedAt, texts: readonly unknown[]): Promise<RefusalMark[]> {
  if (!texts.some(mayHaveMark)) return [];
  try {
    const rows = await prisma.activityLog.findMany({
      where: { tenantId: at.tenantId, resource: at.resource, resourceId: at.resourceId, action: { in: [REFUSAL_MARK_ACTION, FINAL_CHECK_ACTION] } },
      select: { action: true, details: true }, orderBy: { createdAt: "desc" }, take: MARKS_READ,
    });
    return rows.flatMap(({ action, details }): RefusalMark[] => {
      const d = (details && typeof details === "object" && !Array.isArray(details) ? details : {}) as Record<string, unknown>;
      if (action === FINAL_CHECK_ACTION) {
        const reason = d.finalCheck === true ? afterWork(refusalReason(d.reason)) : null;
        return reason ? [{ text: String(d.reason), reason }] : [];
      }
      if (typeof d.text !== "string" || !d.text || typeof d.code !== "string") return [];
      const params = (d.params && typeof d.params === "object" && !Array.isArray(d.params) ? d.params : {}) as RefusalReason["params"];
      return [{ text: d.text, reason: { code: d.code, params }, ...(typeof d.stepId === "string" ? { stepId: d.stepId } : {}) }];
    });
  } catch (err) {
    logger.warn({ resource: at.resource, resourceId: at.resourceId, err }, "refusal reasons could not be read");
    return [];
  }
}
