import { apiFetch, ApiRequestError } from "./api";

/** Shape of the password-login (and OAuth exchange) reply when a second factor is required. */
export type MfaChallenge = { mfaRequired: true; mfaToken: string; methods?: string[] };
export type SessionBundle = {
  token: string;
  refreshToken: string;
  user: { id: string; email: string; name: string | null; role: string };
  tenant: { id: string; name: string; slug: string; plan: string };
};
export type MfaStatus = { enabled: boolean; pendingEnrollment: boolean; recoveryCodesRemaining: number };

export function isMfaChallenge(value: unknown): value is MfaChallenge {
  return typeof value === "object" && value !== null
    && (value as { mfaRequired?: unknown }).mfaRequired === true
    && typeof (value as { mfaToken?: unknown }).mfaToken === "string";
}

export type MfaFactor = { code: string } | { recoveryCode: string };

/** A 6-digit authenticator code (spaces tolerated) or a recovery code (upper-cased, spaces dropped). */
export function toFactor(input: string, mode: "code" | "recovery"): MfaFactor | null {
  const cleaned = input.replace(/\s+/g, "");
  if (mode === "code") return /^\d{6}$/.test(cleaned) ? { code: cleaned } : null;
  const recovery = cleaned.toUpperCase();
  return /^[A-Z0-9]{5}-?[A-Z0-9]{5}$/.test(recovery) ? { recoveryCode: recovery } : null;
}

export type MfaFailure = "expired" | "locked" | "invalid" | "unavailable" | "generic";

/** Maps the server reply onto a localized category; the raw server text is never shown. */
export function mfaFailure(error: unknown): MfaFailure {
  if (!(error instanceof ApiRequestError)) return "generic";
  if (error.status === 429) return "locked";
  if (error.status === 401) return /expired|sign in again/i.test(error.message) ? "expired" : "invalid";
  if (error.status >= 500 && error.status < 600) return "unavailable";
  return "generic";
}

/** Recovery codes as a downloadable plain-text file body. */
export function recoveryCodesText(codes: readonly string[]): string {
  return `${codes.join("\n")}\n`;
}

export const mfaApi = {
  verify: (mfaToken: string, factor: MfaFactor) =>
    apiFetch<SessionBundle>("/auth/mfa/verify", { method: "POST", body: JSON.stringify({ mfaToken, ...factor }) }),
  status: (token: string) => apiFetch<MfaStatus>("/auth/mfa", { token }),
  enroll: (token: string, password?: string) =>
    apiFetch<{ secret: string; otpauthUrl: string }>("/auth/mfa/enroll", {
      token, method: "POST", body: JSON.stringify(password ? { password } : {}),
    }),
  confirm: (token: string, code: string) =>
    apiFetch<{ recoveryCodes: string[]; otherSessionsSignedOut?: boolean }>("/auth/mfa/enroll/confirm", {
      token, method: "POST", body: JSON.stringify({ code }),
    }),
  disable: (token: string, factor: MfaFactor) =>
    apiFetch<{ message: string }>("/auth/mfa/disable", { token, method: "POST", body: JSON.stringify(factor) }),
  regenerate: (token: string, code: string) =>
    apiFetch<{ recoveryCodes: string[] }>("/auth/mfa/recovery-codes", {
      token, method: "POST", body: JSON.stringify({ code }),
    }),
};
