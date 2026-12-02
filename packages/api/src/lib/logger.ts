import pino from "pino";
import { zodErrorForLog } from "./validation-log";

/**
 * Serializers shared by the app logger (and its tests). `err` is the key every
 * call site uses; a ZodError is reduced to field names + codes so a validation
 * failure can never write the rejected value into the log (M-35).
 */
export const logSerializers: pino.LoggerOptions["serializers"] = {
  err: (e: unknown) => zodErrorForLog(e) ?? pino.stdSerializers.err(e as Error),
};

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "debug",
  serializers: logSerializers,
  transport:
    process.env.NODE_ENV === "development"
      ? { target: "pino-pretty", options: { colorize: true } }
      : undefined,
});
