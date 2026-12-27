import { withApprovalDetails } from "./details";
import { OUTSIDE_ASK, withOutsideAsk } from "../external/outside-ask-text";
import { RIGHT_LOST } from "./decider-right";
import { isPermissionQuestion } from "./open-gate";

/**
 * BRA-P0-04h — GET /approvals için dar yanıt yüzeyi (veri minimizasyonu).
 *
 * Eskiden `include: run → pipeline → company` ham `run.input/output/error`,
 * `pipeline.steps` ve tüm Approval sütunlarını (nonce, actionHash, tenantId,
 * consumedAt …) döndürüyordu. İstemcilerin okuduğu alanlar (web approvals /
 * dashboard / NotificationBell, mobil approvals + ana sayfa) şunlardır:
 *   onay    : id, type, status, description, amountUsd, createdAt, runId,
 *             artifact, metadata.toolName
 *   ilişki  : run.pipeline.company.name (web kartı), run.pipeline.name (groupBy)
 * Geri kalan her şey çıkar; `metadata` yalnız `toolName`e indirilir (`input`,
 * `note`, `handoffId` … dışarı çıkmaz; artifact sunucuda ham metadata'dan çıkarılır).
 */

export const APPROVAL_LIST_SELECT = {
  id: true,
  runId: true,
  type: true,
  status: true,
  description: true,
  amountUsd: true,
  metadata: true, // yalnız sunucu içi (artifact çıkarımı); yanıta sızmaz → projectApprovalRow
  decidedBy: true,
  decidedAt: true,
  expiresAt: true,
  openEnded: true,
  actionHash: true, // server only (`shown` in present.ts); never in the answer
  createdAt: true,
  run: {
    select: {
      id: true,
      pipeline: {
        select: {
          id: true,
          name: true,
          company: { select: { id: true, name: true, slug: true, config: true } },
        },
      },
    },
  },
} as const;

const { run: _run, actionHash: _hash, ...runDetailColumns } = APPROVAL_LIST_SELECT;
/** The same columns without the run: the detail already is the run. */
export const RUN_DETAIL_APPROVAL_SELECT = runDetailColumns;

/** Yanıta çıkan metadata: yalnız `toolName` (dashboard ikon/başlık). */
export function publicApprovalMetadata(metadata: unknown): { toolName?: string } {
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const t = (metadata as Record<string, unknown>).toolName;
    if (typeof t === "string") return { toolName: t };
  }
  return {};
}

/** Ham metadata'yı dar hâle indirir; diğer alanlar olduğu gibi kalır. */
export function projectApprovalRow<T extends { metadata: unknown }>(row: T): Omit<T, "metadata"> & { metadata: { toolName?: string } } {
  return { ...row, metadata: publicApprovalMetadata(row.metadata) };
}

/** The stored description of a question holds its first 2,000 characters without a sign; the whole one is in the metadata. */
const MAX_QUESTION = 20_000;
export function withWholeQuestion<T extends { type?: unknown; description?: unknown; metadata: unknown }>(row: T): T & { descriptionCut?: true } {
  if (row.type !== "INPUT" || typeof row.description !== "string" || !row.metadata || typeof row.metadata !== "object" || Array.isArray(row.metadata)) return row;
  const { question } = row.metadata as Record<string, unknown>;
  if (typeof question !== "string" || question.length <= row.description.length || !question.startsWith(row.description)) return row;
  return question.length <= MAX_QUESTION ? { ...row, description: question } : { ...row, description: question.slice(0, MAX_QUESTION) + "…", descriptionCut: true };
}

/**
 * An open-ended card (open-ended.ts) has no time limit a person should see: its date is null, except the one its own program
 * set. A row without the mark leaves as it always did, without the column.
 */
export function withWait<T extends object>(row: T): Omit<T, "openEnded"> & { openEnded?: true } {
  const { openEnded, ...rest } = row as T & { openEnded?: unknown; type?: unknown };
  if (openEnded !== true) return rest as Omit<T, "openEnded">;
  return { ...rest, ...(rest.type === OUTSIDE_ASK ? {} : { expiresAt: null }), openEnded: true } as unknown as Omit<T, "openEnded"> & { openEnded: true };
}

/** Why the server closed a waiting card (gone-sweep.ts, or the time of the outside program itself); nobody decided it. Read from the stored row. */
export function goneOf(row: { type?: unknown; openEnded?: unknown; metadata: unknown }): { gone?: string } {
  const m = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata as Record<string, unknown> : {};
  if (m.closedBy === "system:gone" && typeof m.gone === "string") return { gone: m.gone };
  return row.openEnded === true && row.type === OUTSIDE_ASK && m.closedBy === "system:expiry" ? { gone: "program_deadline" } : {};
}

/** The same was approved before, by a person who was no longer allowed to when it was to be done (decider-right.ts). Read from the stored row. */
export const askedAgainOf = (row: { metadata: unknown }): { askedAgain?: string } =>
  row.metadata && typeof row.metadata === "object" && (row.metadata as Record<string, unknown>).askedAgain === RIGHT_LOST ? { askedAgain: RIGHT_LOST } : {};

/**
 * A waiting site question is stored as INPUT, but it is no question of an agent: words are no answer to it, and it is allowed only
 * where it was asked. It leaves with a type of its own; a client that does not know the type offers no yes and no field for words.
 */
export const kindOf = (row: { type?: unknown; openEnded?: unknown; metadata: unknown }): { type?: "SITE_PERMISSION" } =>
  row.openEnded === true && isPermissionQuestion(row) ? { type: "SITE_PERMISSION" } : {};

/** Longer than any honest reason; the phone offers no yes for one that is cut (it ends in "…" behind this length). */
const MAX_AGENT_TEXT = 2_000;

/**
 * An approval inside the run detail: the same public form as a row of the approval list. The run page and the phone read two
 * things more: the whole question of an agent, and that the server closed the approval because its time was over.
 */
export function runDetailApproval<T extends { type?: unknown; metadata: unknown }>(row: T) {
  const m = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata as Record<string, unknown> : {};
  const shown = withWait(projectApprovalRow(withOutsideAsk(withEscapeDisplay(withApprovalDetails(row)))));
  return {
    ...shown,
    ...kindOf(row),
    ...goneOf(row),
    ...askedAgainOf(row),
    metadata: {
      ...shown.metadata,
      ...(row.type === "INPUT" && typeof m.question === "string" ? { question: m.question } : {}),
      ...(m.closedBy === "system:expiry" ? { closedBy: m.closedBy } : {}),
    },
  };
}

/**
 * BRA-P2-02c: for SANDBOX_ESCAPE the visible action is derived from metadata (via `details`), NOT
 * from the agent-written `description` — a spoofed description must not mislead the approver. The
 * original text survives only as clamped `additionalText`. Other types are returned untouched.
 */
export function withEscapeDisplay<T extends { type?: unknown; description?: unknown; details?: { dataTransfer?: string[] | null } }>(row: T): T {
  if (row.type !== "SANDBOX_ESCAPE") return row;
  const shown = row.details?.dataTransfer?.[0] ?? "sandbox escape";
  const said = typeof row.description === "string" ? row.description.replace(/\s+/g, " ").trim() : "";
  const extra = said.length > MAX_AGENT_TEXT ? said.slice(0, MAX_AGENT_TEXT) + "…" : said;
  return { ...row, description: `Sandbox escape: ${shown}`, additionalText: extra || null };
}
