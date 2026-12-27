// OTO-05: a schedule that the failure limit switched off starts nothing again until a person turns it on, so the people of its
// company are told. The pause itself is in activity_log.
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { notifyUser } from "../../services/push";

const MAX_RECIPIENTS = 200;

/** Once per pause: only the transaction that switched the schedule off leads here, after its commit. Carries no names. Never throws. */
export async function notifySchedulePaused({ tenantId, companyId, pipelineId }: { tenantId: string; companyId: string; pipelineId: string }): Promise<void> {
  try {
    await runWithTenant(tenantId, async () => {
      const members = await prisma.user.findMany({
        where: { tenantId, companyMemberships: { some: { tenantId, companyId } } },
        select: { id: true }, orderBy: { id: "asc" }, take: MAX_RECIPIENTS,
      });
      for (const { id } of members) {
        await notifyUser(id, "risk", {
          title: "Schedule paused", body: "It failed several times in a row. It starts again when you turn it on.",
          data: { kind: "company", id: companyId, pipelineId },
          localized: { title: "push.schedulePausedTitle", body: "push.schedulePausedBody" },
        });
      }
    });
  } catch (err) {
    logger.warn({ pipelineId, err }, "Schedule pause notice failed");
  }
}
