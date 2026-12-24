/** Sign-in of a closed account: no session, only a short pass for the data download and the deletion. */
import jwt from "jsonwebtoken";
import { env } from "../config/env";
import { AppError } from "../middleware/error";
import { CLOSED_TOKEN_TYPE, isAccountClosed } from "./account-closure";
import { SECOND_STEP_REQUIRED } from "./second-step-copy";
import { signOutEverywhereEnabled } from "./session-version";
import { ACCOUNT_CLOSED, accountClosedMessage } from "./account-closure-copy";

/** What travels behind the one-time code of a web sign-in when it gave no session. */
export type ClosedAccountPass = { closedAccountToken: string } | { secondStepHandle: string };

const CLOSED_TOKEN_TTL = "30m";

/** 403 with a stable code. The error handler puts the sentence into the language of the request. */
export function accountClosedError(closedAccountToken?: string): AppError {
  return new AppError(403, accountClosedMessage("en"), closedAccountToken ? { closedAccountToken } : undefined, ACCOUNT_CLOSED);
}

/**
 * For `.catch()`: turns an ACCOUNT_CLOSED refusal into the pass inside it, and throws every other error again.
 * Web sign-in through a provider ends in a redirect, so a closed account cannot be told there: the pass travels
 * behind the same single-use code, and redeeming the code then answers like every other sign-in. The question for
 * the second step (lib/second-step.ts) travels the same way.
 */
export function closedAccountPass(err: unknown): ClosedAccountPass {
  if (err instanceof AppError && err.code === ACCOUNT_CLOSED) {
    const token = (err.details as { closedAccountToken?: unknown } | undefined)?.closedAccountToken;
    if (typeof token === "string") return { closedAccountToken: token };
  }
  if (err instanceof AppError && err.code === SECOND_STEP_REQUIRED) {
    const handle = (err.details as { secondStepHandle?: unknown } | undefined)?.secondStepHandle;
    if (typeof handle === "string") return { secondStepHandle: handle };
  }
  throw err;
}

/**
 * Called where a session would be issued, so after the person proved who they are. A closed account gets no
 * session; the refusal carries a short pass that opens only the routes marked with `closedAccountMay`.
 */
export async function refuseSessionOfClosedAccount(user: { userId: string; tenantId: string; role: string; tokenVersion?: number | null }): Promise<void> {
  if (!await isAccountClosed(user.tenantId, user.userId)) return;
  throw accountClosedError(jwt.sign(
    { userId: user.userId, tenantId: user.tenantId, role: user.role, typ: CLOSED_TOKEN_TYPE,
      ...(signOutEverywhereEnabled() ? { tv: user.tokenVersion ?? 0 } : {}) },
    env.JWT_SECRET,
    { algorithm: "HS256", expiresIn: CLOSED_TOKEN_TTL },
  ));
}
