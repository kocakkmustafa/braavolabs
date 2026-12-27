import { AppError } from "../../middleware/error";

const UNCONFIRMED = "CALL_UNCONFIRMED";
const NOT_RECORDED = "CALL_NOT_RECORDED";

/** Sent, but whether the phone rang is not known. A second call would be paid too. */
export const callUnconfirmed = () =>
  new AppError(502, "The provider did not confirm the call. It may have been placed: check with the provider before calling again.", undefined, UNCONFIRMED);

export const callNotRecorded = () =>
  new AppError(502, "The call was placed, but it could not be recorded. Do not call again.", undefined, NOT_RECORDED);

/** The call may have been placed although it is reported as an error. */
export const mayHaveCalled = (err: unknown): boolean =>
  err instanceof AppError && (err.code === UNCONFIRMED || err.code === NOT_RECORDED);
