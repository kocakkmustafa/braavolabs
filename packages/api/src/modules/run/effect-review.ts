import { z } from "zod";
import type { EffectInput } from "./effect-input";
import { commandReviewKind, commandReviewSchema } from "./remote-input";

// BRA-455 BIL-02: what a person reads before a computer types, presses keys or
// scrolls (execution-grant.md, "Readable review"). It is part of the execution
// grant itself, so the signed action hash covers every character of it, and the
// one consumption of that grant is the one use of this review. Pure: no
// database, no clock.
//
// The operation comes from the server's step, the target from the native code of
// the desktop that will act. Nothing is ever cut: what does not fit is refused.
// The text may be private. It belongs in the review answer to the one phone and
// in the answer to the desktop that asked, never in a log, push, list or audit.
export const readableReview = "computer.input.v1";
export const clickTool = "computer.click.v1";
const grantTool = "run.executor.effect.v1";
/** JSON bytes of a text one person can still read, and of the whole review
 * (the phone's review answer is limited to 16384 bytes). */
export const readableTextBytes = 8_192;
const reviewBytes = 13_312;

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
export const readable = (value: string) => bytes(value) <= readableTextBytes;
const text = (max: number) => z.string().max(max).refine(value => !/\p{Surrogate}/u.test(value));

/** Where the input goes, as the desktop reads it from the system. `field` is the
 * focused field (null: the app names none); a scroll has none. */
export const targetSchema = z.strictObject({
  appName: text(200),
  windowId: z.number().int().positive().max(0xffff_ffff),
  windowTitle: text(500),
  field: z.strictObject({ role: text(100).min(1), label: text(500) }).nullable(),
  // BIL-07: the input reaches the app without bringing it to the front. Absent = it is brought there.
  background: z.literal(true).optional(),
});
export type InputTarget = z.infer<typeof targetSchema>;

export const inputReviewSchema = z.strictObject({
  kind: z.literal(readableReview),
  app: z.string(),
  op: z.enum(["type", "key", "scroll"]),
  value: z.string(),
  x: z.number().nullable(),
  y: z.number().nullable(),
  target: targetSchema,
});
export type InputReview = z.infer<typeof inputReviewSchema>;
/** What a grant can show: a text, keys or a scroll, or one remote command (EK2-04). */
export const grantReviewSchema = z.union([inputReviewSchema, commandReviewSchema]);
export type GrantReview = z.infer<typeof grantReviewSchema>;

/** The review of one step and one target, or null when nobody could read it; "too_long"
 * when only its length is in the way: asking again gives the same answer. */
export function inputReview(step: EffectInput, target: InputTarget): InputReview | "too_long" | null {
  if (step.op === "click" || !readable(step.value)) return null;
  // A text needs a field the system can name; a scroll goes to a point, not to a field.
  if (step.op === "type" ? target.field === null : step.op === "scroll" && target.field !== null) return null;
  const review: InputReview = { kind: readableReview, app: step.app, op: step.op, value: step.value, x: step.x, y: step.y, target };
  return bytes(review) <= reviewBytes ? review : "too_long";
}

/** The stored review says exactly what this step does. */
export function reviewShows(step: EffectInput, stored: unknown): boolean {
  const parsed = inputReviewSchema.safeParse(stored);
  if (!parsed.success) return false;
  const again = inputReview(step, parsed.data.target);
  return again !== null && again !== "too_long" && (["app", "op", "value", "x", "y"] as const).every(key => again[key] === parsed.data[key]);
}

/** A paired action with such a review, or a click, which is shown by its picture and window:
 * only a client that shows it may read or approve it. */
export const needsReadableScreen = (action: { toolName?: unknown; input: unknown }): boolean =>
  action.toolName === clickTool || action.toolName === grantTool && typeof action.input === "object" && action.input !== null && "review" in action.input;

/** Whether a client that names what it shows (`X-Braavo-Shows`, a comma-separated list) can show this
 * action. A click and a command have their own names: an app that reads a text review out need not
 * show a picture, nor a whole command. */
export function screenShows(header: string | undefined, action: { toolName?: unknown; input: unknown }): boolean {
  const kind = (action.input as { review?: { kind?: unknown } } | null)?.review?.kind;
  const needed = action.toolName === clickTool ? clickTool : kind === commandReviewKind ? commandReviewKind : readableReview;
  return (header ?? "").split(",").some(name => name.trim() === needed);
}
