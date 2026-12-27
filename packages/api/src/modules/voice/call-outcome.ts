import { deniedBeforeSend, isFailedAfterSend, noConnection } from "../../lib/egress-rules";
import { AppError } from "../../middleware/error";

const UNCONFIRMED = "CALL_UNCONFIRMED";
const NOT_RECORDED = "CALL_NOT_RECORDED";

/** How long the provider may take to accept a call. */
export const CALL_REQUEST_MS = 15_000;

/** Sent, but whether the phone rang is not known. A second call would be paid too. */
export const callUnconfirmed = () =>
  new AppError(502, "The provider did not confirm the call. It may have been placed: check with the provider before calling again.", undefined, UNCONFIRMED);

export const callNotRecorded = () =>
  new AppError(502, "The call was placed, but it could not be recorded. Do not call again.", undefined, NOT_RECORDED);

/** `fetch` tells the reason in `cause`. The provider was never reached, so no phone rings. */
export function callNotReached(err: unknown): AppError | null {
  const why = noConnection(err) ? err : (err as { cause?: unknown } | null)?.cause;
  if (isFailedAfterSend(err) || !noConnection(why)) return null;
  // An open connection can lose its way too, after the request went out: then these two are not said by `connect`.
  const { code, syscall } = why as { code: string; syscall?: unknown };
  if ((code === "EHOSTUNREACH" || code === "ENETUNREACH") && syscall !== "connect") return null;
  return deniedBeforeSend(new AppError(503, "The voice provider could not be reached. No call was placed."));
}

/** The call may have been placed although it is reported as an error. */
export const mayHaveCalled = (err: unknown): boolean =>
  err instanceof AppError && (err.code === UNCONFIRMED || err.code === NOT_RECORDED);

/** Everything a call needs before it is sent. What goes wrong here placed no call. */
export async function beforeCall<T>(prepare: () => Promise<T>): Promise<T> {
  try {
    return await prepare();
  } catch (err) {
    throw deniedBeforeSend(err instanceof AppError ? err : new AppError(503, "The key of the voice provider could not be read. No call was placed."));
  }
}
