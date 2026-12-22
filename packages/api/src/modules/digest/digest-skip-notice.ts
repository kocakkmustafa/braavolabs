// SOH-09 b: tell the phone that a scheduled digest did not run. At most one
// notice per pipeline per digest gap; the skip itself stays in activity_log.
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import type { NotificationCopyKey } from "../../lib/notificationCopy";
import { redis } from "../../lib/redis";
import { runWithTenant } from "../../lib/tenant-context";
import { notifyUser } from "../../services/push";
import { bounded } from "../device/bounded";
import { DIGEST_MIN_GAP_MS, type DigestSkipReason } from "./digest-limit";

const MAX_RECIPIENTS = 200;

const BODY: Record<DigestSkipReason, { key: NotificationCopyKey; text: string }> = {
  digest_frequency: { key: "push.digestSkippedFrequency", text: "The limit on how often digests run was reached." },
  digest_company_cap: { key: "push.digestSkippedFrequency", text: "The limit on how often digests run was reached." },
  digest_budget_exhausted: { key: "push.digestSkippedBudget", text: "A spending limit has no room left for it." },
  digest_budget_unreadable: { key: "push.digestSkippedSettings", text: "Its settings or limits could not be read." },
  digest_invalid: { key: "push.digestSkippedSettings", text: "Its settings or limits could not be read." },
};

/**
 * One notice to the current members of the digest's company, under their
 * "risks" preference (on by default), linking to the company. Carries no
 * amounts or names. The slot is claimed before the send: an uncertain send is
 * never repeated, and without Redis nothing is sent. Never throws.
 */
export async function notifyDigestSkipped(
  scope: { tenantId: string; companyId: string; pipelineId: string }, reason: DigestSkipReason,
): Promise<void> {
  const { tenantId, companyId, pipelineId } = scope;
  try {
    const slot = await bounded(
      redis.set(`digest:skip-notice:${pipelineId}`, reason, "PX", DIGEST_MIN_GAP_MS, "NX"), null);
    if (slot !== "OK") return;
    await runWithTenant(tenantId, async () => {
      const members = await prisma.user.findMany({
        where: { tenantId, companyMemberships: { some: { tenantId, companyId } } },
        select: { id: true }, orderBy: { id: "asc" }, take: MAX_RECIPIENTS,
      });
      const body = BODY[reason];
      for (const { id } of members) {
        await notifyUser(id, "risk", {
          title: "Scheduled digest skipped", body: body.text, data: { kind: "company", id: companyId, pipelineId },
          localized: { title: "push.digestSkippedTitle", body: body.key },
        });
      }
    });
  } catch (err) {
    logger.warn({ pipelineId, reason, err }, "Digest skip notice failed");
  }
}
