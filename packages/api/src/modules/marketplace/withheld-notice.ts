// A schedule or a webhook starts its run while nobody looks at it, so the people of its company (whoever set it up is one of
// them) are told once that it goes without its connector tools. The step and activity_log say it for every run.
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { redis } from "../../lib/redis";
import { runWithTenant } from "../../lib/tenant-context";
import { notifyUser } from "../../services/push";
import { bounded } from "../device/bounded";

const MAX_RECIPIENTS = 200;
/** One notice per pipeline in this time, however often it runs. */
export const WITHHELD_NOTICE_GAP_MS = 7 * 24 * 60 * 60_000;

/** The slot is claimed before the send, and without Redis nothing is sent. Carries no names. Never throws. */
export async function notifyConnectorsWithheld(
  { tenantId, companyId, pipelineId, runId }: { tenantId: string; companyId: string; pipelineId: string; runId: string },
): Promise<void> {
  try {
    const slot = await bounded(redis.set(`connectors:withheld-notice:${pipelineId}`, runId, "PX", WITHHELD_NOTICE_GAP_MS, "NX"), null);
    if (slot !== "OK") return;
    await runWithTenant(tenantId, async () => {
      const members = await prisma.user.findMany({
        where: { tenantId, companyMemberships: { some: { tenantId, companyId } } },
        select: { id: true }, orderBy: { id: "asc" }, take: MAX_RECIPIENTS,
      });
      for (const { id } of members) {
        await notifyUser(id, "risk", {
          title: "A run went without its connectors", body: "It started without a person, so it did not get its connector tools. Start it yourself if it needs them.",
          data: { kind: "run", id: runId, pipelineId },
          localized: { title: "push.connectorsWithheldTitle", body: "push.connectorsWithheldBody" },
        });
      }
    });
  } catch (err) {
    logger.warn({ pipelineId, err }, "Withheld connector notice failed");
  }
}
