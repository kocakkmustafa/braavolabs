/**
 * MOB-11: with LOCK_STATUS_WAKE an approval push also wakes the iPhone app in the background, so that it can read the
 * counts on its lock screen again. The push says nothing about counts. OFF by default; only the literal "true" turns it on.
 */
export const lockWake = (): { _contentAvailable?: true } =>
  process.env.LOCK_STATUS_WAKE === "true" ? { _contentAvailable: true } : {};
