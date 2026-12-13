/**
 * Memory Consolidation Cron — runs daily to promote/deprecate memory items.
 *
 * - Promotes CANDIDATE memories with high confidence + use count to APPROVED
 * - Deprecates APPROVED memories not used in 90 days
 * - Logs all consolidation activity
 */

import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";

const CONSOLIDATION_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

/** Exported for unit tests; initConsolidationCron drives it on the timer. */
export async function runConsolidation() {
  // BR-P0-004: the company listing spans tenants — see approval/expiry-cron.ts.
  return runWithoutTenant("cron:memory-consolidation", () => runConsolidationImpl());
}

type SweepCompany = { id: string; tenantId: string };

/**
 * One company's promote + deprecate + activity log, as ONE tenant-bound transaction (BRA-ADAY-7
 * pattern, same as approval/expiry-cron.ts): the writes are RLS-bound to the company's own tenant,
 * each `where` also names `company.tenantId` (defence in depth, same shape as recallMemory), and a
 * failure rolls the whole unit back instead of leaving promoted rows without their log.
 */
async function consolidateCompany(company: SweepCompany, staleDate: Date) {
  return tenantTx(async (tx) => {
    // Promote candidates with high confidence and use count
    const promoted = await tx.memoryItem.updateMany({
      where: {
        companyId: company.id,
        company: { tenantId: company.tenantId },
        status: "CANDIDATE",
        confidence: { gte: 0.8 },
        useCount: { gte: 3 },
      },
      data: { status: "APPROVED", promotedAt: new Date() },
    });

    // Deprecate stale approved memories (not used in 90 days)
    const deprecated = await tx.memoryItem.updateMany({
      where: {
        companyId: company.id,
        company: { tenantId: company.tenantId },
        status: "APPROVED",
        lastUsedAt: { not: null, lt: staleDate },
      },
      data: { status: "DEPRECATED" },
    });

    if (promoted.count > 0 || deprecated.count > 0) {
      await tx.activityLog.create({
        data: {
          tenantId: company.tenantId,
          actor: "system",
          action: "memory.consolidation",
          resource: "company",
          resourceId: company.id,
          details: { promoted: promoted.count, deprecated: deprecated.count },
        },
      });
    }
    return { promoted: promoted.count, deprecated: deprecated.count };
  });
}

async function runConsolidationImpl() {
  logger.info("Starting memory consolidation cron");

  let companies: SweepCompany[];
  try {
    // Get all tenants with companies (the only system-scoped statement of the sweep)
    companies = await prisma.company.findMany({
      where: { status: "ACTIVE" },
      select: { id: true, tenantId: true },
    });
  } catch (err) {
    logger.error({ error: err }, "Memory consolidation failed");
    return;
  }

  const staleDate = new Date();
  staleDate.setDate(staleDate.getDate() - 90);

  let totalPromoted = 0;
  let totalDeprecated = 0;
  let companiesFailed = 0;

  for (const company of companies) {
    try {
      // Each company runs under ITS OWN tenant; one company failing must not stop the others.
      const done = await runWithTenant(company.tenantId, () => consolidateCompany(company, staleDate));
      totalPromoted += done.promoted;
      totalDeprecated += done.deprecated;
    } catch (err) {
      companiesFailed += 1;
      logger.error(
        { companyId: company.id, tenantId: company.tenantId, error: err },
        "Memory consolidation failed for company",
      );
    }
  }

  const summary = {
    totalPromoted,
    totalDeprecated,
    companiesProcessed: companies.length - companiesFailed,
    companiesFailed,
  };
  // A sweep where every company failed (RLS role, database outage) must not read as a normal
  // "completed" info line: warn as soon as any company failed.
  if (companiesFailed > 0) logger.warn(summary, "Memory consolidation completed with failures");
  else logger.info(summary, "Memory consolidation completed");
}

let consolidationTimer: NodeJS.Timeout | null = null;

export function initConsolidationCron() {
  // Run once on startup (after 1 minute delay)
  setTimeout(() => {
    runConsolidation();
  }, 60_000);

  // Then run every 24 hours
  consolidationTimer = setInterval(runConsolidation, CONSOLIDATION_INTERVAL_MS);

  logger.info("Memory consolidation cron initialized (24h interval)");
}

export function stopConsolidationCron() {
  if (consolidationTimer) {
    clearInterval(consolidationTimer);
    consolidationTimer = null;
  }
}
