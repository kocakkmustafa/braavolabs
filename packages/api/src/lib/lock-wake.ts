import { logger } from "./logger";

/**
 * MOB-11: with LOCK_STATUS_WAKE an approval push also wakes the iPhone app in the background, so that it can read the
 * counts on its lock screen again. The push says nothing about counts. An approval decided or closed sends a wake too
 * (`wakeAfterClose`). OFF by default; only the literal "true" turns it on.
 */
export const lockWake = (): { _contentAvailable?: true } =>
  process.env.LOCK_STATUS_WAKE === "true" ? { _contentAvailable: true } : {};

/**
 * An approval was decided or closed: the phones of the workspace are woken, with nothing to see, so that they read their
 * lock screen counts again. Call it after the commit. Behind the same switch; nobody waits for it and it never fails
 * the caller.
 */
export function wakeAfterClose(tenantId: string): void {
  if (!lockWake()._contentAvailable) return;
  void import("../services/push")
    .then((push) => push.wakePhones(tenantId))
    .catch((err) => logger.warn({ err, tenantId }, "Silent wake after an approval closed failed (non-fatal)"));
}
