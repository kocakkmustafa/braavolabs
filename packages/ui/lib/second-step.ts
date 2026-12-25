/** GUV-01: the second step of a sign-in and its settings (docs/sign-in-security.md). */
import { apiFetch, ApiRequestError } from "./api";

export type SignedIn = {
  token: string;
  refreshToken: string;
  user: { id: string; email: string; name: string | null; role: string };
  tenant: { id: string; name: string; slug: string; plan: string };
};
/** `codeNeeded` false: the person came in with a recovery code just now and may switch it off without another one. */
export type SecondStepState = { on: boolean; recoveryCodesLeft: number; password: boolean; codeNeeded: boolean };

/** The handle inside a refusal that asks for the second step, or null for any other error. It is no session. */
export const secondStepHandle = (error: unknown): string | null =>
  error instanceof ApiRequestError && error.code === "SECOND_STEP_REQUIRED" ? error.secondStepHandle ?? null : null;

/** The text of a refusal, under auth.secondStep. The words of the server are never shown. */
export function secondStepErrorKey(error: unknown): string {
  if (!(error instanceof ApiRequestError)) return "failed";
  switch (error.code) {
    case "SECOND_STEP_WRONG": return "wrong";
    case "SECOND_STEP_EXPIRED": return "expired";
    case "SECOND_STEP_PROOF": return "wrongPassword";
    case "FRESH_SIGN_IN_NEEDED": return "freshSignIn";
    case "VERIFY_EMAIL_FIRST": return "verifyEmail";
    case "SECOND_STEP_SETUP_EXPIRED": return "setupExpired";
    case "SECOND_STEP_ON":
    case "SECOND_STEP_OFF": return "changed";
  }
  if (error.status === 429) return "tooMany";
  return error.status >= 500 ? "unavailable" : "failed";
}

const post = <T>(path: string, body: object, token?: string) =>
  apiFetch<T>(`/auth/second-step${path}`, { method: "POST", body: JSON.stringify(body), ...(token ? { token } : {}) });

export const secondStepApi = {
  /** `code`: six digits from the app, or a recovery code. */
  pass: (handle: string, code: string) => post<SignedIn>("", { handle, code }),
  /** Null: the server does not offer it. */
  state: async (token: string) =>
    (await apiFetch<{ secondStep?: SecondStepState }>("/auth/security", { token })).secondStep ?? null,
  setUp: (token: string, password?: string) => post<{ key: string; link: string }>("/setup", password ? { password } : {}, token),
  confirm: (token: string, code: string) => post<{ recoveryCodes: string[] }>("/confirm", { code }, token),
  renew: (token: string, code: string) => post<{ recoveryCodes: string[] }>("/recovery-codes", { code }, token),
  off: (token: string, code?: string) => post<unknown>("/off", code ? { code } : {}, token),
};
