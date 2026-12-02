/**
 * Validation failures must never put the offending VALUE in a log line (M-35).
 *
 * Zod issue messages and `ZodError.message` routinely echo input ("received
 * 'secret'", custom messages that interpolate the value), and the thrown error
 * is often handed straight to the logger. Logs therefore carry only the field
 * path and the issue code.
 */

export interface ZodIssueLike {
  path?: ReadonlyArray<string | number | symbol>;
  code?: string;
}

export interface SafeIssue {
  /** Dotted field path ("<root>" when the issue is on the whole value). */
  path: string;
  /** Zod issue code, e.g. invalid_type, too_small, invalid_enum_value. */
  code: string;
}

/** Field name + error code per issue. Never the message, received value or expected list. */
export function zodIssueSummary(issues: ReadonlyArray<ZodIssueLike>): SafeIssue[] {
  return issues.map((i) => ({
    path: (i.path ?? []).map((p) => String(p)).join(".") || "<root>",
    code: typeof i.code === "string" ? i.code : "unknown",
  }));
}

function isZodErrorLike(err: unknown): err is { issues: ZodIssueLike[] } {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "ZodError" &&
    Array.isArray((err as { issues?: unknown }).issues)
  );
}

/**
 * Log-safe shape for a ZodError, or null when `err` is not one. Duck-typed on
 * name + issues so it also catches an error from a second zod copy, where
 * `instanceof ZodError` would be false.
 */
export function zodErrorForLog(err: unknown): { type: "ZodError"; message: string; issues: SafeIssue[] } | null {
  if (!isZodErrorLike(err)) return null;
  return { type: "ZodError", message: "Validation failed", issues: zodIssueSummary(err.issues) };
}
