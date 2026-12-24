/**
 * Company-template marketplace service.
 *
 * Three core operations:
 *
 *   exportCompanyToTemplate(companyId, opts)
 *     Captures the company's current shape (pipelines, agents,
 *     primitives) into a JSON snapshot suitable for
 *     republishing into another tenant. Credentials + tenant-bound
 *     ids are stripped — only the structure travels.
 *
 *   installTemplate(templateId, tenantId, opts)
 *     Creates a fresh Company in the installing tenant by replaying
 *     the snapshot. Agents are minted with new ids; pipelines
 *     reference the new agent ids and start disabled.
 *
 *   rateTemplate(templateId, tenantId, rating, review?)
 *     1..5 rating, one per (template, tenant). Average and count
 *     are refreshed on the template row so the catalog can sort
 *     by rating without a scan.
 */

import { portableSnapshot, portablePrimitives, primitiveEnum } from "./portable-snapshot";
import type { Prisma } from "@prisma/client";
import crypto from "node:crypto";
import { prisma, tenantTx } from "../../lib/db";
import { assertCompanyCapacity } from "../company/company-capacity";
import { assertAgentBatchCapacity } from "../company/agent-capacity";
import { seedCreatorAsOwner } from "../company/owner-seed";
import { guardAgentTools } from "../agent/tool-policy";
import { z } from "zod";
import { AppError } from "../../middleware/error";
import { assertNoReservedStepNames } from "../pipeline/reserved-step-names";
import { importedPlaybookConfig, isPlaybookConfig, playbookCaptureEnabled, readAnyPlaybookMarker } from "./playbook";
import type { JobBudget } from "../run/job-budget";
import { afterCursorWhere, decodeCursor, encodeCursor, LIST_ORDER, parseLimit } from "../run/list-cursor";

// ── Snapshot shape ──────────────────────────────────────────

interface AgentSnapshot {
  // Stable handle used to rewire pipelines to the cloned agent IDs
  // at install time. NOT a real DB id — the installer mints fresh
  // CUIDs and looks them up via this key.
  handle: string;
  name: string;
  role: string;
  systemPrompt: string;
  model: string;
  maxTokens: number;
  tools: unknown;
}

interface PipelineSnapshot {
  name: string;
  description?: string;
  trigger: "MANUAL" | "SCHEDULED" | "WEBHOOK" | "EVENT";
  schedule?: string;
  pipelineType: "SEQUENTIAL" | "HIERARCHICAL";
  managerAgentHandle?: string;
  maxDelegationDepth: number;
  steps: unknown;
  config: unknown;
}

interface MemorySeed {
  type: "EPISODIC" | "SEMANTIC" | "PROCEDURAL";
  content: string;
  metadata?: unknown;
}

export interface CompanyTemplateSnapshot {
  schemaVersion?: 1;
  name: string;
  description: string | null;
  primitives: unknown;
  agents: AgentSnapshot[];
  pipelines: PipelineSnapshot[];
  memorySeeds: MemorySeed[];
}

// ── Export ──────────────────────────────────────────────────

export async function exportCompanyToTemplate(
  companyId: string,
  tenantId: string,
  target: "catalog" | "file" = "catalog",
): Promise<CompanyTemplateSnapshot> {
  const company = await prisma.company.findFirst({
    where: { id: companyId, tenantId }, select: { id: true, name: true, description: true, primitives: true },
  });
  if (!company) throw new AppError(404, "Company not found");
  const [companyAgents, companyPipelines] = await Promise.all([
    prisma.agent.findMany({ where: { companyId: company.id },
      select: { id: true, name: true, role: true, model: true, maxTokens: true, tools: true },
      orderBy: { id: "asc" }, // the order in which a run looks for the agent of a step
    }),
    prisma.pipeline.findMany({ where: { companyId: company.id },
      select: { name: true, description: true, trigger: true, schedule: true, pipelineType: true,
        ...(target === "file" ? { schedulePolicy: { select: { threshold: true } } } : {}),
        managerAgentId: true, maxDelegationDepth: true, steps: true, config: true },
    }),
  ]);

  if (target === "file" && companyPipelines.some(p => p.schedulePolicy?.threshold != null)) {
    throw new AppError(409, "Team files cannot preserve schedule failure thresholds");
  }

  // Private prose is never portable. Do not resolve or copy memory references.
  // Stable handles so the installer can map manager refs even after
  // ids are reissued.
  const handleByOldId = new Map<string, string>();
  const agents: AgentSnapshot[] = companyAgents.map((a, index) => {
    const handle = `agent-${index + 1}`;
    handleByOldId.set(a.id, handle);
    return {
      handle,
      name: a.name,
      role: a.role,
      systemPrompt: "[redacted]",
      model: a.model,
      maxTokens: a.maxTokens,
      tools: a.tools,
    };
  });

  const pipelines: PipelineSnapshot[] = companyPipelines.map((p) => ({
    name: p.name,
    description: p.description ?? undefined,
    trigger: p.trigger,
    schedule: p.schedule ?? undefined,
    pipelineType: p.pipelineType,
    managerAgentHandle: p.managerAgentId ? handleByOldId.get(p.managerAgentId) : undefined,
    maxDelegationDepth: p.maxDelegationDepth,
    steps: p.steps,
    // EK1-08: a playbook takes its replay limit along; every other setting stays here. A damaged one refuses the export.
    config: isPlaybookConfig(p.config) ? { playbookCap: readAnyPlaybookMarker(p.config)!.cap } : {},
  }));

  const snapshot = portableSnapshot({
    name: company.name,
    description: company.description ?? null,
    primitives: company.primitives,
    agents,
    pipelines,
  });

  // Legacy imports can have arbitrary memory IDs, including short identifiers.
  // Reject exact references in the retained labels without reading any content.
  const labels = new Set<string>();
  function collect(value: unknown) {
    if (typeof value === "string") labels.add(value);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  }
  collect(snapshot);
  if (labels.size > 4096) throw new AppError(400, "Too many template references");
  const references = await prisma.memoryItem.findMany({
    where: { companyId: company.id, id: { in: [...labels] } }, select: { id: true }, take: 1,
  });
  if (references.some(row => labels.has(row.id))) throw new AppError(400, "Private template reference");
  return snapshot;
}

/**
 * BRA-111b: a PUBLISHED snapshot is what other tenants install, so it must not carry step names the hierarchical runner
 * reserves. Checked on the publish route only: the read-only micro-app export reuses exportCompanyToTemplate and must keep
 * working for a company whose older pipelines already carry such a name.
 */
export function assertSnapshotPublishable(snapshot: Pick<CompanyTemplateSnapshot, "pipelines">): void {
  for (const p of snapshot.pipelines) assertNoReservedStepNames(p.steps);
}

// ── Install ─────────────────────────────────────────────────

interface InstalledTemplate {
  companyId: string;
  slug: string;
  setupRequired: { prompts: boolean; reviewBindings: boolean };
}

export async function installTemplate(
  templateId: string,
  tenantId: string,
  opts: { companyNameOverride?: string },
  userId: string | undefined,
  /** BRA-217: REQUIRED. The installing user's role: a template is foreign state, see materialiseTemplate. */
  toolActor: { role: string },
): Promise<InstalledTemplate> {
  const template = await prisma.companyTemplate.findUnique({ where: { id: templateId } });
  if (!template) throw new AppError(404, "Template not found");
  if (template.visibility === "PRIVATE" && template.publisherTenantId !== tenantId) {
    throw new AppError(404, "Template not found");
  }
  if (template.visibility === "PUBLIC" && !template.isApproved) {
    throw new AppError(404, "Template not found");
  }
  if (template.pricing === "PAID") {
    // There is no server-verified checkout for template purchases yet.
    throw new AppError(503, "Paid template installation is unavailable until verified checkout is implemented.");
  }

  return materialiseTemplate(template.id, tenantId, template.snapshot, opts, userId, toolActor);
}

export async function materialiseTemplate(
  templateId: string | null,
  tenantId: string,
  rawSnapshot: unknown,
  opts: {
    companyNameOverride?: string;
    /** EK3-06: the installer's connector tools per agent handle, already checked against the signed package, and its receipt. */
    bundle?: { connectorTools: Record<string, string[]>; details: Prisma.InputJsonObject };
  },
  userId: string | undefined, // oluşturan; yoksa (sistem yolu) OWNER eklenmez
  /**
   * BRA-217: REQUIRED. A template snapshot is FOREIGN state (another tenant may have published it), so this is a
   * side door around the agent write routes: every tool name in it is validated as newly added (`previous = []`)
   * with the INSTALLER's role and plan, before anything is written. Refusal = no company, agent or pipeline.
   */
  toolActor: { role: string },
): Promise<InstalledTemplate> {
  const snapshot = portableSnapshot(rawSnapshot);
  const checkedTools: string[][] = [];
  for (const a of snapshot.agents) {
    const bound = opts.bundle && Object.hasOwn(opts.bundle.connectorTools, a.handle) ? opts.bundle.connectorTools[a.handle] : [];
    checkedTools.push(await guardAgentTools({
      tenantId, role: toolActor.role, requested: bound.length ? [...(a.tools as unknown[] ?? []), ...bound] : a.tools ?? [], previous: [], where: "template.install",
    }));
  }
  const name = opts.companyNameOverride ?? snapshot.name;
  const slug =
    `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "")}` +
    "-" + crypto.randomBytes(10).toString("hex");

  // Single transaction so a half-installed template can't leave the
  // tenant with orphan agents or pipelines.
  const result = await tenantTx(async (tx) => {
    await assertCompanyCapacity(tx, tenantId);
    await assertAgentBatchCapacity(tx, tenantId, snapshot.agents.length);
    const company = await tx.company.create({
      data: {
        tenantId,
        name,
        slug,
        description: snapshot.description ?? null,
        primitives: snapshot.primitives as any,
        status: "DRAFT",
      },
    });
    await seedCreatorAsOwner(tx, { tenantId, companyId: company.id, userId });

    const handleToNewId = new Map<string, string>();
    for (const [index, a] of snapshot.agents.entries()) {
      const created = await tx.agent.create({
        data: {
          companyId: company.id,
          name: a.name,
          role: a.role,
          systemPrompt: a.systemPrompt,
          model: a.model,
          maxTokens: a.maxTokens,
          tools: checkedTools[index] as any,
        },
      });
      handleToNewId.set(a.handle, created.id);
    }

    for (const p of snapshot.pipelines) {
      assertNoReservedStepNames(p.steps); // BRA-111b: published/older snapshots too; throwing here aborts the install transaction
      const managerAgentId = p.managerAgentHandle ? handleToNewId.get(p.managerAgentHandle) ?? null : null;
      const { playbookCap } = p.config as { playbookCap?: JobBudget };
      // Never installed without its limit, and never where nobody could see that it has one.
      if (playbookCap && !playbookCaptureEnabled()) throw new AppError(409, "Playbooks are not available here", undefined, "playbooks_off");
      await tx.pipeline.create({
        data: {
          companyId: company.id,
          name: p.name,
          description: p.description ?? null,
          enabled: false,
          trigger: p.trigger,
          schedule: p.schedule ?? null,
          pipelineType: p.pipelineType,
          managerAgentId,
          maxDelegationDepth: p.maxDelegationDepth,
          steps: p.steps as any,
          config: (playbookCap ? importedPlaybookConfig(playbookCap) : {}) as unknown as Prisma.InputJsonValue,
        },
      });
    }

    // A file has no catalog entry or marketplace install receipt.
    if (templateId !== null) {
      // assertCompanyCapacity holds the tenant row lock until commit. A concurrent
      // copy therefore sees the first receipt, even under tenant-scoped RLS.
      const available = {
        id: templateId, pricing: "FREE",
        OR: [
          { visibility: "PRIVATE", publisherTenantId: tenantId },
          { visibility: "UNLISTED" },
          { visibility: "PUBLIC", isApproved: true },
        ],
      } satisfies Prisma.CompanyTemplateWhereUniqueInput;
      try {
        // Lock the available catalog row even on repeat installs so withdrawal
        // cannot race the commit. Only read a single tenant-local receipt ID.
        const locked = await tx.companyTemplate.update({
          where: available,
          data: { installCount: { increment: 0 } },
          select: { installs: { where: { tenantId }, select: { id: true }, take: 1 } },
        });
        if (!locked?.installs.length) {
          await tx.companyTemplate.update({
            where: { id: templateId, installs: { none: { tenantId } } },
            data: { installCount: { increment: 1 } },
          });
        }
      } catch (err) {
        if ((err as { code?: string }).code === "P2025") throw new AppError(409, "Template no longer available");
        throw err;
      }

      await tx.templateInstall.create({
        data: {
          templateId,
          tenantId,
          installedCompanyId: company.id,
        },
      });
    }

    await tx.activityLog.create({
      data: {
        tenantId,
        actor: opts.bundle && userId ? userId : "marketplace",
        action: opts.bundle ? "bundle.apply" : templateId === null ? "template.file.import" : "template.install",
        resource: "company",
        resourceId: company.id,
        details: opts.bundle ? opts.bundle.details : { templateId },
      },
    });

    return {
      companyId: company.id, slug: company.slug,
      // Always review locally. Older snapshots cannot prove whether bindings existed.
      setupRequired: { prompts: snapshot.agents.length > 0, reviewBindings: true },
    };
  });
  return result;
}

// ── Ratings ─────────────────────────────────────────────────

export async function rateTemplate(
  templateId: string,
  tenantId: string,
  rating: number,
  review?: string,
): Promise<void> {
  // `Number.isInteger` also rejects NaN (both range comparisons are false for NaN) and fractions:
  // the average below is exact only for integer ratings.
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new AppError(400, "rating must be between 1 and 5");
  }
  const exists = await prisma.companyTemplate.findUnique({ where: { id: templateId } });
  if (!exists) throw new AppError(404, "Template not found");
  // Require that the tenant has installed the template before they
  // can rate it. Stops rating-bombs from random tenants.
  const installed = await prisma.templateInstall.findFirst({
    where: { templateId, tenantId },
  });
  if (!installed) {
    throw new AppError(403, "Install the template before rating it");
  }
  // BRA-180: the catalog average must NOT be recomputed from `template_ratings` here. That table has
  // row-level security, so under the restricted runtime role a rater only sees their own rating and
  // the aggregate would silently overwrite the catalog with (own rating, count 1). The catalog row
  // (`company_templates`, global, no row-level security) is locked instead and updated from its own
  // numbers plus the rater's previous rating (their own row, visible): total = avg * count - previous
  // + new. Ratings are integers, so round(avg * count) is exact.
  await tenantTx(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ avg: number; count: number }>>`
      SELECT rating_avg AS avg, rating_count AS count FROM company_templates WHERE id = ${templateId} FOR UPDATE`;
    const row = locked[0];
    if (!row) throw new AppError(404, "Template not found");
    // A publisher can withdraw a template while a rating is waiting on the lock.
    // Publisherless system templates have no publisher to withdraw them.
    const current = await tx.companyTemplate.findUnique({
      where: { id: templateId }, select: { visibility: true, publisherTenantId: true, isApproved: true },
    });
    if (!current || (current.visibility === "PUBLIC" && !current.isApproved) ||
        (current.visibility === "PRIVATE" && current.publisherTenantId !== null && current.publisherTenantId !== tenantId)) {
      throw new AppError(404, "Template not found");
    }
    // Read the previous rating only AFTER the lock: two raters on one template are serialized.
    const previous = await tx.templateRating.findUnique({
      where: { templateId_tenantId: { templateId, tenantId } },
      select: { rating: true },
    });
    await tx.templateRating.upsert({
      where: { templateId_tenantId: { templateId, tenantId } },
      create: { templateId, tenantId, rating, review },
      update: { rating, review },
    });
    const oldCount = Math.max(0, Number(row.count));
    // A catalog count that drifted to 0 while this tenant's rating exists is treated as "that rating
    // is the only one": the previous rating becomes the whole total and nothing is subtracted twice.
    const drifted = previous !== null && oldCount === 0;
    const oldTotal = drifted ? (previous?.rating ?? 0) : Math.round(Number(row.avg) * oldCount);
    const newCount = previous && !drifted ? oldCount : oldCount + 1;
    const newTotal = oldTotal - (previous?.rating ?? 0) + rating;
    const newAvg = Math.min(5, Math.max(1, newTotal / newCount)); // newCount >= 1 here
    await tx.companyTemplate.update({
      where: { id: templateId },
      data: { ratingAvg: newAvg, ratingCount: newCount },
    });
  });
}

// ── Public catalog listing ──────────────────────────────────

export const TEMPLATE_LIST_DEFAULT_LIMIT = 24;
export const TEMPLATE_LIST_MAX_LIMIT = 100;
/**
 * Query contract. Everything is a plain string (Express gives strings or
 * arrays); repeated params / unknown keys fail `.strict()` -> 400.
 *   category   one primitive (the catalog has no separate category column;
 *              a template's category is the primitive it touches)
 *   primitives comma list, ALL must be present on the template
 *   pricing    FREE | PAID
 * category and primitives are ANDed: category=X&primitives=Y,Z requires
 * X, Y and Z all on the template.
 * q is a Prisma contains (insensitive) match: percent and underscore are NOT
 * escaped, exactly as the pre-filter endpoint behaved (LIKE wildcards pass).
 */
export const templateListQuerySchema = z.object({
  q: z.string().max(200).optional(),
  category: primitiveEnum.optional(),
  primitives: z.string().max(200).optional(),
  pricing: z.enum(["FREE", "PAID"]).optional(),
  // sort=rating (default) is the legacy order; sort=newest enables keyset paging.
  sort: z.enum(["rating", "newest"]).default("rating"),
  limit: z.string().optional(),
  cursor: z.string().optional(),
}).strict();

/**
 * Server-side hard cap for the legacy (sort=rating, no limit) listing. The
 * pre-filter endpoint was unbounded and the catalog is small, so existing
 * callers keep working; but an unbounded read is a resource-exhaustion
 * vector as the catalog grows. Anything past this is only reachable through
 * sort=newest + cursor paging.
 */
export const LEGACY_LIST_HARD_MAX = 500;

const LEGACY_ORDER = [{ ratingAvg: "desc" as const }, { installCount: "desc" as const }, { name: "asc" as const }];

export async function listPublicTemplates(rawQuery: unknown): Promise<{ items: unknown[]; nextCursor: string | null; truncated: boolean }> {
  const q = templateListQuerySchema.parse(rawQuery ?? {});
  const newest = q.sort === "newest";
  // Keyset paging needs a total order made of IMMUTABLE columns. The legacy
  // order (ratingAvg, installCount) changes on every rating/install, so a
  // cursor over it would skip/duplicate rows between pages. Hence cursors
  // exist only for sort=newest (createdAt desc, id desc).
  if (!newest && q.cursor !== undefined) throw new AppError(400, "cursor sort=newest gerektirir");
  // newest: default 24 / max 100. rating: limit (max 100) is a plain cap;
  // without limit the hard cap LEGACY_LIST_HARD_MAX applies (take = cap + 1 to detect truncation).
  const limit = parseLimit(q.limit, TEMPLATE_LIST_DEFAULT_LIMIT, TEMPLATE_LIST_MAX_LIMIT);
  if (limit === null) throw new AppError(400, "Invalid limit. Use an integer between 1 and " + TEMPLATE_LIST_MAX_LIMIT + ".");
  const take = newest ? limit + 1 : q.limit === undefined ? LEGACY_LIST_HARD_MAX + 1 : limit;
  const cursor = q.cursor === undefined ? undefined : decodeCursor(q.cursor);
  if (cursor === null) throw new AppError(400, "Invalid cursor.");

  const wanted = new Set<string>();
  if (q.category) wanted.add(q.category);
  if (q.primitives !== undefined) {
    for (const raw of q.primitives.split(",")) {
      const parsed = primitiveEnum.safeParse(raw.trim());
      if (!parsed.success) throw new AppError(400, "Invalid primitives filter.");
      wanted.add(parsed.data);
    }
  }

  const and: any[] = [];
  const text = q.q?.trim();
  if (text) and.push({ OR: [{ name: { contains: text, mode: "insensitive" } }, { description: { contains: text, mode: "insensitive" } }] });
  for (const p of wanted) and.push({ primitives: { array_contains: [p] } });
  if (cursor) and.push(afterCursorWhere(cursor));
  // PUBLIC + approved only: UNLISTED is slug-only, PRIVATE never listed.
  const where: any = { visibility: "PUBLIC", isApproved: true, ...(q.pricing ? { pricing: q.pricing } : {}), ...(and.length ? { AND: and } : {}) };

  const rows = await prisma.companyTemplate.findMany({
    where,
    orderBy: newest ? LIST_ORDER : LEGACY_ORDER,
    ...(take !== undefined ? { take } : {}),
    select: {
      id: true, slug: true, name: true, version: true, vendor: true, description: true,
      iconUrl: true, screenshotUrls: true, primitives: true, pricing: true, priceUsd: true,
      installCount: true, ratingAvg: true, ratingCount: true, createdAt: true,
    },
  });
  for (const row of rows) row.primitives = portablePrimitives(row.primitives);
  if (!newest) {
    const truncated = q.limit === undefined && rows.length > LEGACY_LIST_HARD_MAX;
    return { items: truncated ? rows.slice(0, LEGACY_LIST_HARD_MAX) : rows, nextCursor: null, truncated };
  }
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return { items, nextCursor: hasMore && last ? encodeCursor(last) : null, truncated: false };
}
