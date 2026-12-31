/**
 * ENT-03: deletes skill install approvals that expired more than 30 days ago.
 *
 * Behind SKILL_INSTALL_APPROVAL_CLEANUP (OFF). The age, the table and the batch size are fixed in the database function
 * (migration 20261231200000_skill_install_approval_retention); this only calls it, at the start of the server and then once
 * a day. The activity_log entries of an approval stay. Several servers may run it: a row is deleted by one of them.
 */
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithoutTenant } from "../../lib/tenant-context";

export const APPROVAL_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** The function deletes at most this many rows per call. */
export const APPROVAL_CLEANUP_BATCH = 1000;

export const approvalCleanupEnabled = () => process.env.SKILL_INSTALL_APPROVAL_CLEANUP === "true";

/** Every expired approval past its 30 days, one short transaction per batch. Returns how many were deleted. */
export function deleteExpiredApprovals(): Promise<number> {
  return runWithoutTenant("cron:skill-install-approval-cleanup", async () => {
    let total = 0;
    for (;;) {
      const [row] = await tenantTx((tx) => tx.$queryRaw<{ deleted: number }[]>`
        SELECT public.delete_expired_skill_install_approvals() AS deleted`);
      const deleted = row?.deleted ?? 0;
      total += deleted;
      if (deleted < APPROVAL_CLEANUP_BATCH) return total;
    }
  });
}

let timer: NodeJS.Timeout | null = null;
let running = false;

function tick(): void {
  if (running) return;
  running = true;
  void deleteExpiredApprovals()
    .then((deleted) => { if (deleted) logger.info({ deleted }, "skill install approvals: expired ones deleted"); })
    .catch((err) => logger.error({ err }, "skill install approval cleanup failed, it is tried again in a day"))
    .finally(() => { running = false; });
}

/** No-op unless SKILL_INSTALL_APPROVAL_CLEANUP=true. Runs at once too, so that a server restarted every day still does it. */
export function initApprovalCleanup(): void {
  if (timer || !approvalCleanupEnabled()) return;
  timer = setInterval(tick, APPROVAL_CLEANUP_INTERVAL_MS);
  timer.unref();
  tick();
}

export function stopApprovalCleanup(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
