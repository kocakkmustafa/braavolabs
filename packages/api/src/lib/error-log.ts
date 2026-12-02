/**
 * Log-safe shape of a thrown value (BRA-205, follow-up to BRA-196).
 *
 * Call sites used to flatten an error with `(err as Error).message` and put the
 * string under `err:`. That bypasses the logger's serializers, and the message
 * of a validation or database error routinely echoes the rejected value (Zod
 * "received …", Prisma "Invalid `prisma.x.create()` invocation: { data: … }").
 * Call sites now hand the error OBJECT to the logger and this serializer
 * decides what is safe to write:
 *   - ZodError            → field path + issue code only
 *   - Prisma client error → type, code and the constraint/field NAMES from meta;
 *                           message reduced to its first line, no argument dump
 *   - any other Error     → pino's standard shape, with `cause` handled the same
 *                           way (pino would otherwise serialise a wrapped
 *                           ZodError/Prisma error's message untouched)
 * The stack of a redacted error keeps its frames only (the first lines of
 * `stack` repeat the message).
 */
import { stdSerializers } from "pino";
import { zodErrorForLog } from "./validation-log";

const MAX_CAUSE_DEPTH = 3;
const MAX_FIRST_LINE = 200;
const SAFE_META_KEYS = ["target", "modelName", "field_name", "column", "constraint", "table"] as const;

function isPrismaClientError(err: unknown): err is Error & { code?: unknown; meta?: unknown; clientVersion?: unknown } {
  if (typeof err !== "object" || err === null) return false;
  const name = (err as { name?: unknown }).name;
  return typeof name === "string" && name.startsWith("PrismaClient");
}

/** Stack frames only ("    at …" lines); the header lines repeat the message. */
function framesOnly(stack: unknown): string | undefined {
  if (typeof stack !== "string") return undefined;
  const frames = stack.split("\n").filter((l) => /^\s+at /.test(l));
  return frames.length ? frames.join("\n") : undefined;
}

function safeMeta(meta: unknown): Record<string, string | string[]> | undefined {
  if (typeof meta !== "object" || meta === null) return undefined;
  const out: Record<string, string | string[]> = {};
  for (const key of SAFE_META_KEYS) {
    const v = (meta as Record<string, unknown>)[key];
    if (typeof v === "string") out[key] = v.slice(0, 120);
    else if (Array.isArray(v) && v.every((x) => typeof x === "string")) out[key] = (v as string[]).map((x) => x.slice(0, 120));
  }
  return Object.keys(out).length ? out : undefined;
}

function prismaErrorForLog(err: Error & { code?: unknown; meta?: unknown; clientVersion?: unknown }) {
  const firstLine = String(err.message ?? "").split("\n").find((l) => l.trim() !== "") ?? "";
  return {
    type: err.name,
    message: firstLine.trim().slice(0, MAX_FIRST_LINE),
    ...(typeof err.code === "string" ? { code: err.code } : {}),
    ...(safeMeta(err.meta) ? { meta: safeMeta(err.meta) } : {}),
    ...(typeof err.clientVersion === "string" ? { clientVersion: err.clientVersion } : {}),
    stack: framesOnly(err.stack),
  };
}

/**
 * Message for an exception already captured by Sentry (`exception.values[]`:
 * the type name plus the message string). Same rules as the log serializer:
 * a ZodError's message is JSON of its issues (values included) and a Prisma
 * client error's message dumps the call arguments.
 */
export function safeExceptionValue(type: unknown, value: unknown): unknown {
  if (typeof value !== "string") return value;
  const name = typeof type === "string" ? type : "";
  if (name === "ZodError" || name === "$ZodError") return "Validation failed";
  if (name.startsWith("PrismaClient")) {
    return value.split("\n").find((l) => l.trim() !== "")?.trim().slice(0, MAX_FIRST_LINE) ?? "";
  }
  return value;
}

export function errorForLog(err: unknown, depth = 0): unknown {
  const zod = zodErrorForLog(err);
  if (zod) return zod;
  if (isPrismaClientError(err)) return prismaErrorForLog(err);
  // Strings, numbers, undefined and plain objects pass through as before.
  if (!(err instanceof Error)) return err;
  const out = stdSerializers.err(err) as Record<string, unknown>;
  // pino folds each cause's message and stack into the outer error's own
  // ("outer: inner") — which would carry a wrapped Zod/Prisma message past the
  // redaction. Restore this error's OWN message and stack; causes are
  // serialised separately below.
  out.message = err.message;
  out.stack = err.stack;
  if ("cause" in out) delete out.cause;
  const cause = (err as { cause?: unknown }).cause;
  if (cause !== undefined && depth < MAX_CAUSE_DEPTH) out.cause = errorForLog(cause, depth + 1);
  return out;
}
