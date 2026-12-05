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
  | "APPLE_BUNDLE_NOT_CONFIGURED";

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
}

export interface AppleScopeInput {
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
}
