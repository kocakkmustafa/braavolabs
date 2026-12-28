import type { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";
import { ACCOUNT_CLOSED, accountClosedMessageFor } from "../lib/account-closure-copy";
import { logger } from "../lib/logger";
import { isRetiredRefusal } from "../lib/retired-models";
import { SECOND_STEP_REQUIRED, secondStepMessageFor } from "../lib/second-step-copy";
import { ScopeStopError } from "../modules/pipeline/scope-stop-guard";
import { keptAnswer, LATER_MODEL_FAILED, stoppedAnswerField } from "../modules/pipeline/stopped-answer";
import { spendRefusalStatus, thrownReason } from "../modules/spend-cap/refusal-reason";
import { isSpendBlocked, SPEND_STOPPED, SPEND_STOPPED_STATUS, spendStopScope, spendStopScopeOfError } from "../modules/spend-cap/spend-stop";

export class AppError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public details?: unknown,
    /** Stable, client-localizable machine code (e.g. EMAIL_SENDING_DISABLED). */
    public code?: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

type StructuralError = {
  type?: string;
  statusCode?: number;
  message?: string;
};

/**
 * Well-known Express / body-parser error codes we want to map to
 * meaningful HTTP statuses instead of leaking as 500.
 */
function mapKnownError(err: unknown): { status: number; message: string } | null {
  const e = (err ?? {}) as StructuralError;
  // body-parser oversized body
  if (e.type === "entity.too.large" || e.statusCode === 413) {
    return { status: 413, message: "Request body too large (max 1MB)" };
  }
  // body-parser invalid JSON
  if (e.type === "entity.parse.failed" || err instanceof SyntaxError) {
    return { status: 400, message: "Invalid JSON in request body" };
  }
  // body-parser unsupported charset
  if (e.type === "charset.unsupported") {
    return { status: 415, message: "Unsupported charset" };
  }
  // CORS-generated errors
  if (e.message?.includes("CORS")) {
    return { status: 403, message: "CORS policy denied this request" };
  }
  return null;
}

export function errorHandler(
  err: Error,
  req: Request,
  res: Response,
  _next: NextFunction,
) {
  // What was refused, in a code and values: beside the old text, for a client that says it in its own words.
  let errorReason = thrownReason(err);
  // The start of a run says "Spend limit reached" and names the limit in its details, or that paid calls are stopped after an overrun.
  if (!errorReason && err instanceof AppError && err.code === SPEND_STOPPED) {
    const details = err.details as { scope?: unknown; halted?: unknown } | undefined;
    const scope = spendStopScope(details?.scope);
    if (details?.halted === true) errorReason = { code: "SPEND_HALTED", params: {} };
    else if (scope) errorReason = { code: SPEND_STOPPED, params: { scope } };
  }
  if (err instanceof AppError) {
    const code = err.code ?? errorReason?.code;
    res.status(err.statusCode).json({
      // The refusals every client shows as they are: in the language of the request.
      error: err.code === ACCOUNT_CLOSED ? accountClosedMessageFor(req.headers["accept-language"])
        : err.code === SECOND_STEP_REQUIRED ? secondStepMessageFor(req.headers["accept-language"]) : err.message,
      details: err.details,
      ...(code ? { code } : {}),
      ...(errorReason ? { errorReason } : {}),
    });
    return;
  }

  // MAL-04 p: a call refused because a customer limit is reached carries a stable code and the scope,
  // so a client can offer the raise-or-stop choice. The other spend refusals follow below.
  const spendScope = spendStopScopeOfError(err);
  if (spendScope) {
    res.status(SPEND_STOPPED_STATUS).json({ error: "Spend limit reached", code: SPEND_STOPPED, details: { scope: spendScope }, errorReason });
    return;
  }

  // ONY-05: a call outside a run while the global Stop is on.
  if (err instanceof ScopeStopError) {
    res.status(409).json({ error: err.message, code: "SCOPE_STOPPED", ...(errorReason ? { errorReason } : {}), ...stoppedAnswerField(err) });
    return;
  }

  // Every other spend refusal: a code instead of a bare 500. One that may have cost money stays a 500, so nobody reads it as "nothing happened".
  const refused = isSpendBlocked(err) ? errorReason : null;
  if (refused && spendRefusalStatus(refused.code) === 422) {
    logger.warn({ err, path: req.path, method: req.method, requestId: req.id }, "Spend refused");
    res.status(422).json({ error: err.message, code: refused.code, errorReason: refused });
    return;
  }

  // The workspace's own choice of a model that its provider has ended: the person can change it.
  if (isRetiredRefusal(err)) {
    res.status(400).json({ error: err.message, code: "MODEL_NOT_OFFERED", ...stoppedAnswerField(err) });
    return;
  }

  // A later model failed and an earlier one had answered: its paid answer goes along. Still a 500, the question did not succeed.
  if (keptAnswer(err)) {
    logger.error({ err, path: req.path, method: req.method, requestId: req.id }, "A later model failed");
    res.status(500).json({ error: LATER_MODEL_FAILED, requestId: req.id, ...stoppedAnswerField(err) });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: "Validation error",
      details: err.issues,
    });
    return;
  }

  // Known framework errors mapped to proper HTTP status.
  const mapped = mapKnownError(err);
  if (mapped) {
    res.status(mapped.status).json({ error: mapped.message });
    return;
  }

  // Unknown / truly unexpected — log with request context, return 500
  // without leaking stack details to the client.
  logger.error(
    {
      err,
      path: req.path,
      method: req.method,
      requestId: req.id,
    },
    "Unhandled error",
  );
  res.status(500).json({
    error: "Internal server error",
    requestId: req.id,
    ...(refused ? { code: refused.code, errorReason: refused } : {}),
  });
}
