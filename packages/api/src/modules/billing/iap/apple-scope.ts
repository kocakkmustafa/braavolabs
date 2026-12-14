/**
 * BRA-300 (A3): is a (correctly signed) Apple notification FOR US?
 *
 * Apple signs the notifications of every app and of the Sandbox with the same chain, so a valid signature
 * says "from Apple", not "for this app, from this environment". The bundle id and the environment of the
 * signed payload (the outer `data` and the inner signed transaction) are compared with configuration.
 *
 * No imports from the app (env, prisma): a pure module, tested on its own. The configuration values are
 * passed in by the caller (apple.ts reads them from `env`).
 *
 * Errors carry a FIXED code only and never echo the offending value (the log may be public).
 */

/** Apple's documented environments. Other strings are refused. */
export const ALL_APPLE_ENVIRONMENTS = ["Production", "Sandbox", "Xcode", "LocalTesting"] as const;
export type AppleEnvironment = (typeof ALL_APPLE_ENVIRONMENTS)[number];

export type AppleScopeCode =
  | "APPLE_BUNDLE_MISMATCH"
  | "APPLE_ENVIRONMENT_NOT_ACCEPTED"
  | "APPLE_BUNDLE_NOT_CONFIGURED"
  | "APPLE_APP_ID_MISMATCH"
  | "APPLE_APP_ID_MISSING"
  | "APPLE_NOTIFICATION_STALE"
  | "APPLE_NOTIFICATION_FROM_FUTURE";

export class AppleNotificationScopeError extends Error {
  readonly code: AppleScopeCode;
  /** true = our configuration is incomplete: the delivery must be retried (503), never acknowledged and dropped. */
  readonly retryable: boolean;

  constructor(code: AppleScopeCode, retryable = false) {
    super(`Apple notification refused (${code})`);
    this.name = "AppleNotificationScopeError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface AppleScopeConfig {
  /** APPLE_BUNDLE_ID. Missing/empty is a configuration problem, not a verdict on the notification. */
  bundleId: string | undefined;
  acceptedEnvironments: ReadonlySet<string>;
  /** APPLE_APP_APPLE_ID (BRA-303). Unset = no appAppleId check. */
  appAppleId?: string | undefined;
}

export interface AppleScopeInput {
  /** data.appAppleId of the verified outer payload (a number or a string; Apple sends it in Production only). */
  dataAppAppleId?: unknown;
  dataBundleId: unknown;
  dataEnvironment: unknown;
  txBundleId: unknown;
  txEnvironment: unknown;
}

const KNOWN = new Set<string>(ALL_APPLE_ENVIRONMENTS);

/**
 * APPLE_ASN_ACCEPTED_ENVIRONMENTS: comma separated Apple environment names. Unset/blank = all four (the
 * behaviour before this check: a Sandbox event is still accepted and only marked, see store-environment.ts).
 * An unknown name or an empty entry throws, so a typo cannot silently accept or refuse everything.
 */
export function parseAcceptedEnvironments(raw: string | undefined): ReadonlySet<string> {
  if (raw === undefined || raw.trim() === "") return new Set(ALL_APPLE_ENVIRONMENTS);
  const names = raw.split(",").map((s) => s.trim());
  for (const n of names) {
    if (!KNOWN.has(n)) {
      throw new Error(
        `APPLE_ASN_ACCEPTED_ENVIRONMENTS must be a comma separated list of: ${ALL_APPLE_ENVIRONMENTS.join(", ")}`,
      );
    }
  }
  return new Set(names);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v !== "";
}

/**
 * Throws AppleNotificationScopeError unless the signed payload belongs to our app and to an accepted
 * environment. Exact string comparison (no case folding, no prefix match). An absent or non-string field is
 * never a pass.
 */
export function assertAppleNotificationScope(input: AppleScopeInput, cfg: AppleScopeConfig): void {
  if (!isNonEmptyString(cfg.bundleId)) {
    throw new AppleNotificationScopeError("APPLE_BUNDLE_NOT_CONFIGURED", true);
  }
  if (!isNonEmptyString(input.dataBundleId) || input.dataBundleId !== cfg.bundleId) {
    throw new AppleNotificationScopeError("APPLE_BUNDLE_MISMATCH");
  }
  if (!isNonEmptyString(input.txBundleId) || input.txBundleId !== cfg.bundleId) {
    throw new AppleNotificationScopeError("APPLE_BUNDLE_MISMATCH");
  }
  if (!isNonEmptyString(input.txEnvironment) || !cfg.acceptedEnvironments.has(input.txEnvironment)) {
    throw new AppleNotificationScopeError("APPLE_ENVIRONMENT_NOT_ACCEPTED");
  }
  // the two signed parts must agree
  if (input.dataEnvironment !== input.txEnvironment) {
    throw new AppleNotificationScopeError("APPLE_ENVIRONMENT_NOT_ACCEPTED");
  }
  // BRA-303: the app's numeric Apple id, only when configured and only for Production (Apple does not send it in
  // the Sandbox). Same refusal path as a bundle mismatch: a signed, permanent refusal with a fixed code.
  if (isNonEmptyString(cfg.appAppleId) && input.dataEnvironment === "Production") {
    const got = input.dataAppAppleId;
    if ((typeof got !== "number" && typeof got !== "string") || String(got) === "") {
      throw new AppleNotificationScopeError("APPLE_APP_ID_MISSING");
    }
    if (String(got) !== cfg.appAppleId) {
      throw new AppleNotificationScopeError("APPLE_APP_ID_MISMATCH");
    }
  }
}

/** Clock skew tolerated for a signedDate ahead of our clock (BRA-303). */
export const APPLE_NOTIFY_FUTURE_SKEW_MS = 5 * 60_000;

/**
 * BRA-303: freshness of the signedDate of an already VERIFIED notification. Call it after the signature work.
 * `maxAgeHours` is APPLE_NOTIFY_MAX_AGE_HOURS (default 168 = 7 days). Apple spreads its retries of a failed
 * delivery over roughly 72 hours, so the window must stay wider than that or genuine retries would be refused.
 * undefined maxAgeHours (not configured, e.g. a bare test env) = no age check. An absent signedDate is not
 * judged here (today's behaviour). A stale one is a permanent signed refusal (poison row, 200, no business work); a future-dated one is retryable (503).
 */
export function assertAppleNotificationFresh(
  signedDateMs: unknown,
  nowMs: number,
  maxAgeHours: number | undefined,
): void {
  if (typeof signedDateMs !== "number" || !Number.isFinite(signedDateMs)) return;
  if (signedDateMs > nowMs + APPLE_NOTIFY_FUTURE_SKEW_MS) {
    // Retryable on purpose: a future date may mean OUR clock is behind, and a permanent refusal would drop a
    // genuine notification that Apple never resends. 503 (no ledger row, never poisoned, also past N); Apple retries.
    throw new AppleNotificationScopeError("APPLE_NOTIFICATION_FROM_FUTURE", true);
  }
  if (maxAgeHours !== undefined && nowMs - signedDateMs > maxAgeHours * 3_600_000) {
    throw new AppleNotificationScopeError("APPLE_NOTIFICATION_STALE");
  }
}
