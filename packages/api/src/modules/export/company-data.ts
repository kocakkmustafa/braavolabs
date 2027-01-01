/**
 * EKP-10: the data of one company for its owner, page by page (company-data.md). Off unless FULL_DATA_EXPORT is "true".
 *
 * One list per page, in a fixed order, oldest first, up to the moment the export began. Every query asks for the tenant, the
 * company and the membership again, on every page: whoever loses one of them gets no further page. Selects are explicit and
 * every text passes lib/export-mask.ts, so a key does not leave with a result or a memory.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/db";
import { memberCompany } from "../../lib/company-scope";
import { encryptForTenant } from "../../lib/encryption";
import { maskText, maskValue } from "../../lib/export-mask";
import { AppError } from "../../middleware/error";
import { exportCompanyToTemplate } from "../templates/templates.service";
import { encodeTeamFile } from "../templates/team-file";
import { openExportCursor, ttlMs } from "../user/personal-export-cursor";

export const COMPANY_LISTS = ["runs", "runSteps", "memory", "contacts"] as const;
type List = (typeof COMPANY_LISTS)[number];
/** Results can be long; memories and contacts are short. */
const PAGE: Record<List, number> = { runs: 50, runSteps: 50, memory: 500, contacts: 500 };

const instant = z.string().datetime();
const continuation = z.object({
  page: z.number().int().safe().min(2),
  expiresAt: z.number().int(),
  startedAt: instant,
  list: z.enum(COMPANY_LISTS),
  after: z.object({ id: z.string().min(1), createdAt: instant }).nullable(),
});
type State = z.infer<typeof continuation>;
type Actor = { tenantId: string; userId: string };
type Row = { id: string; createdAt: Date };

const text = (value: string | null) => value === null ? null : maskText(value);

async function rows(list: List, actor: Actor, companyId: string, state: Pick<State, "after" | "startedAt">): Promise<{ last: Row | null; more: boolean; items: unknown[] }> {
  const company = { ...memberCompany(actor), id: companyId };
  const until = { createdAt: { lte: new Date(state.startedAt) } };
  const at = state.after && new Date(state.after.createdAt);
  const from = state.after && at ? { OR: [{ createdAt: { gt: at } }, { createdAt: at, id: { gt: state.after.id } }] } : {};
  const page = { orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }], take: PAGE[list] + 1 };
  const cut = <T extends Row>(found: T[], show: (row: T) => unknown) => {
    const kept = found.slice(0, PAGE[list]);
    return { last: kept.at(-1) ?? null, more: found.length > kept.length, items: kept.map(show) };
  };
  switch (list) {
    case "runs":
      return cut(await prisma.run.findMany({
        where: { AND: [until, from], pipeline: { company } }, ...page,
        select: { id: true, status: true, trigger: true, output: true, error: true, createdAt: true, startedAt: true, completedAt: true,
          pipeline: { select: { id: true, name: true } } },
      }), r => ({ id: r.id, workflowId: r.pipeline.id, workflow: text(r.pipeline.name), status: r.status, trigger: text(r.trigger),
        output: maskValue(r.output), error: text(r.error), createdAt: r.createdAt, startedAt: r.startedAt, completedAt: r.completedAt }));
    case "runSteps":
      return cut(await prisma.runStep.findMany({
        where: { AND: [until, from], run: { pipeline: { company } } }, ...page,
        select: { id: true, runId: true, stepIndex: true, name: true, status: true, output: true, error: true, createdAt: true, completedAt: true },
      }), s => ({ id: s.id, runId: s.runId, position: s.stepIndex, name: text(s.name), status: s.status, output: maskValue(s.output),
        error: text(s.error), createdAt: s.createdAt, completedAt: s.completedAt }));
    case "memory":
      return cut(await prisma.memoryItem.findMany({
        where: { AND: [until, from], company }, ...page,
        select: { id: true, type: true, status: true, content: true, source: true, roleLimited: true, agentRoles: true, createdAt: true, updatedAt: true },
      }), m => ({ id: m.id, type: m.type, status: m.status, content: maskText(m.content), source: text(m.source),
        /** The agent roles that read it; null is every role. */
        agentRoles: m.roleLimited ? m.agentRoles.map(maskText) : null, createdAt: m.createdAt, updatedAt: m.updatedAt }));
    case "contacts":
      return cut(await prisma.contact.findMany({
        where: { AND: [until, from], company }, ...page,
        select: { id: true, email: true, name: true, phone: true, linkedinUrl: true, tags: true, properties: true, lastContactAt: true, createdAt: true, updatedAt: true },
      }), c => ({ id: c.id, email: c.email, name: text(c.name), phone: c.phone, linkedinUrl: text(c.linkedinUrl), tags: c.tags.map(maskText),
        properties: maskValue(c.properties as Prisma.JsonValue), lastContactAt: c.lastContactAt, createdAt: c.createdAt, updatedAt: c.updatedAt }));
  }
}

/** The team file of AJS-05: a new workspace can import it. It holds no instruction text, tool or binding, and some teams have none. */
async function workflows(companyId: string, tenantId: string) {
  try {
    return { teamFile: encodeTeamFile(await exportCompanyToTemplate(companyId, tenantId, "file")) };
  } catch (err) {
    // A schedule limit or a size the format cannot hold. The other lists do not wait for it, and the file says that it is missing.
    if (err instanceof AppError && (err.statusCode === 400 || err.statusCode === 409)) return { teamFile: null };
    throw err;
  }
}

export async function companyDataPage(actor: Actor, companyId: string, cursor?: string) {
  const { tenantId, userId } = actor;
  const company = await prisma.company.findFirst({ where: { ...memberCompany(actor), id: companyId }, select: { id: true, name: true } });
  if (!company) throw new AppError(404, "Company not found");
  const aad = JSON.stringify(["company-export-v1", tenantId, userId, companyId]);
  const state: State = cursor === undefined
    ? { page: 1, expiresAt: 0, startedAt: new Date().toISOString(), list: COMPANY_LISTS[0], after: null }
    : openExportCursor(cursor, tenantId, aad, continuation);

  // An empty list takes no page of its own; the last one is answered even when it is empty, so that an export always ends.
  let index = COMPANY_LISTS.indexOf(state.list);
  let after = state.after;
  let found = await rows(COMPANY_LISTS[index]!, actor, companyId, { after, startedAt: state.startedAt });
  while (!found.items.length && index < COMPANY_LISTS.length - 1) {
    after = null;
    found = await rows(COMPANY_LISTS[++index]!, actor, companyId, { after, startedAt: state.startedAt });
  }
  const next: Pick<State, "list" | "after"> | null = found.more && found.last
    ? { list: COMPANY_LISTS[index]!, after: { id: found.last.id, createdAt: found.last.createdAt.toISOString() } }
    : index < COMPANY_LISTS.length - 1 ? { list: COMPANY_LISTS[index + 1]!, after: null } : null;
  return {
    exportedAt: state.startedAt,
    company: { id: company.id, name: company.name },
    page: state.page,
    list: COMPANY_LISTS[index]!,
    items: found.items,
    ...(cursor === undefined ? { workflows: await workflows(companyId, tenantId) } : {}),
    nextCursor: next && encryptForTenant(JSON.stringify({ ...next, page: state.page + 1, startedAt: state.startedAt,
      expiresAt: Date.now() + ttlMs } satisfies State), tenantId, aad),
  };
}
