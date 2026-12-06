/** BRA-326: the single rule behind every "Manage Billing" button.
 *
 * Navigate only when the response carries a string that parses as an absolute `https:` address.
 * Every other outcome (no response, no/empty/blank/non-string `url`, relative path, `http:`, `javascript:`,
 * `data:`, unparseable text, a thrown or timed-out request) stays on the page and reports an error.
 * When in doubt: do not go. Nothing here logs the address or the response body. */

/** The address to open, or null when the response must not be followed. */
export function billingPortalTarget(response: unknown): string | null {
  if (!response || typeof response !== "object" || Array.isArray(response)) return null;
  const url = (response as { url?: unknown }).url;
  if (typeof url !== "string" || url.trim() === "") return null;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  return parsed.protocol === "https:" ? parsed.href : null;
}

/** Raised for "the portal gave no usable address"; the UI shows its own translated portal-unavailable text. */
export class BillingPortalUnavailableError extends Error {
  constructor() {
    super("Billing portal returned no usable address.");
    this.name = "BillingPortalUnavailableError";
  }
}

interface OpenBillingPortalOptions {
  request: () => Promise<unknown>;
  navigate: (url: string) => void;
  /** Receives the error to show. Called at most once, never together with `navigate`. */
  fail: (error: unknown) => void;
  /** False once the owner of the button is gone (session changed / unmounted): then do nothing. */
  active?: () => boolean;
}

/** Resolves true only when it navigated (the caller keeps the button disabled while the page unloads). */
export async function openBillingPortal({ request, navigate, fail, active = () => true }: OpenBillingPortalOptions): Promise<boolean> {
  let response: unknown;
  try {
    response = await request();
  } catch (error) {
    if (active()) fail(error);
    return false;
  }
  if (!active()) return false;
  const target = billingPortalTarget(response);
  if (target === null) { fail(new BillingPortalUnavailableError()); return false; }
  navigate(target);
  return true;
}
