/** DGR-06: sender and mobile readback are rolled out together. */
export function expiryNotificationsEnabled(): boolean {
  return process.env.APPROVAL_EXPIRY_NOTIFICATIONS === "true";
}
