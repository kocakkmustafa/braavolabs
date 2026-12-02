import pino from "pino";
import { errorForLog } from "./error-log";

/**
 * Serializers shared by the app logger (and its tests). `err` (and `error`) carry
 * the thrown object; a ZodError is reduced to field names + codes and a Prisma
 * error to its type/code/field names, so a validation or database failure can
 * never write the rejected value into the log (M-35, BRA-205). See error-log.ts.
 */
const serializeError = (e: unknown) => errorForLog(e);

export const logSerializers: pino.LoggerOptions["serializers"] = {
  err: serializeError,
  // Some call sites use `error:` for the thrown object; strings pass through unchanged.
  error: serializeError,
};

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "debug",
  serializers: logSerializers,
  transport:
    process.env.NODE_ENV === "development"
      ? { target: "pino-pretty", options: { colorize: true } }
      : undefined,
});
