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
 *
 * ACCEPTED RISKS (BRA-538), documented here, behaviour unchanged:
 *  - ALL_APPLE_ENVIRONMENTS is the default of APPLE_ASN_ACCEPTED_ENVIRONMENTS, so with the variable unset the
 *    Xcode and LocalTesting environments are accepted as well as Production and Sandbox. This was accepted so that
 *    a store-side environment or a test build never loses a genuine notification (Apple does not resend a 200).
 *    A signed non-Production event is accepted and marked by the store environment stamp (see
 *    store-environment-write.ts); the signature still has to verify.
 *    Setting APPLE_ASN_ACCEPTED_ENVIRONMENTS (for example "Production,Sandbox", or "Production") narrows what is
 *    accepted; the refused rest is recorded as a permanent scope refusal.
 *  - The Apple certificate chain is checked for structure, markers, anchoring to the pinned root, name linkage,
 *    signatures and validity windows, but there is NO OCSP or revocation (CRL) check. The effect: a leaf or
 *    intermediate certificate that Apple revoked early would still verify until it expires. The exposure is
 *    limited to what Apple's own signing keys could sign, and the chain is pinned to exactly three certificates.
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

  /**
   * BRA-538: the environment of the VERIFIED payload, reduced to one of Apple's four names or "unknown". Only this
   * label is ever logged, never the raw value. Errors thrown without a verified payload carry "unknown".
   */
  readonly environment: AppleEnvironment | "unknown";

  constructor(code: AppleScopeCode, retryable = false, environment: unknown = undefined) {
    super(`Apple notification refused (${code})`);
    this.name = "AppleNotificationScopeError";
    this.code = code;
    this.retryable = retryable;
    this.environment = appleEnvironmentLabel(environment);
  }
}

/** A known Apple environment name, otherwise "unknown" (a raw value is never passed on). */
export function appleEnvironmentLabel(value: unknown): AppleEnvironment | "unknown" {
  return typeof value === "string" && (ALL_APPLE_ENVIRONMENTS as readonly string[]).includes(value)
    ? (value as AppleEnvironment)
    : "unknown";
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
  // BRA-538: the environment label for the log level. "Production" if either signed part says so (a mismatch
  // between the parts must not hide a Production event), else the outer part, else the inner one.
  const envLabel =
    input.dataEnvironment === "Production" || input.txEnvironment === "Production"
      ? "Production"
      : appleEnvironmentLabel(input.dataEnvironment) !== "unknown"
        ? input.dataEnvironment
        : input.txEnvironment;
  if (!isNonEmptyString(cfg.bundleId)) {
    throw new AppleNotificationScopeError("APPLE_BUNDLE_NOT_CONFIGURED", true, envLabel);
  }
  if (!isNonEmptyString(input.dataBundleId) || input.dataBundleId !== cfg.bundleId) {
    throw new AppleNotificationScopeError("APPLE_BUNDLE_MISMATCH", false, envLabel);
  }
  if (!isNonEmptyString(input.txBundleId) || input.txBundleId !== cfg.bundleId) {
    throw new AppleNotificationScopeError("APPLE_BUNDLE_MISMATCH", false, envLabel);
  }
  if (!isNonEmptyString(input.txEnvironment) || !cfg.acceptedEnvironments.has(input.txEnvironment)) {
    throw new AppleNotificationScopeError("APPLE_ENVIRONMENT_NOT_ACCEPTED", false, envLabel);
  }
  // the two signed parts must agree
  if (input.dataEnvironment !== input.txEnvironment) {
    throw new AppleNotificationScopeError("APPLE_ENVIRONMENT_NOT_ACCEPTED", false, envLabel);
  }
  // BRA-303: the app's numeric Apple id, only when configured and only for Production (Apple does not send it in
  // the Sandbox). Same refusal path as a bundle mismatch: a signed, permanent refusal with a fixed code.
  if (isNonEmptyString(cfg.appAppleId) && input.dataEnvironment === "Production") {
    const got = input.dataAppAppleId;
    if ((typeof got !== "number" && typeof got !== "string") || String(got) === "") {
      throw new AppleNotificationScopeError("APPLE_APP_ID_MISSING", false, envLabel);
    }
    if (String(got) !== cfg.appAppleId) {
      throw new AppleNotificationScopeError("APPLE_APP_ID_MISMATCH", false, envLabel);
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
