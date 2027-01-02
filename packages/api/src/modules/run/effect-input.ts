import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { runWithTenant } from "../../lib/tenant-context";
import { canonicalAction, computeActionHash } from "../approval/exact-action";
import { computerAction } from "../agent/computer-step";
import { auditToolInput } from "../memory/capture-log";
import { readable, reviewShows } from "./effect-review";
import { scoped } from "./execution-assignment";
import type { Actor } from "./executor-contract";
import { commandShows, isRemoteExec, remoteRefused } from "./remote-input";

// BRA-455 BIL-02: the step input of one supervised native effect, version 2
// (executor-contract.md, "Supervised effect input"). Version 2 names the
// picture the phone showed: a click carries the SHA-256 of the redacted PNG
// the owner approved, everything else carries null. Version 1 had no `v` and
// no picture; it is refused, never read as version 2.
export const effectInputVersion = 2;
const kind = "computer.effect";
const scrollMax = 5_000;
// The keys the desktop can press (its `key_code` table), in one spelling:
// modifiers in the order cmd, ctrl, alt, shift, then one key.
const combination = /^(cmd\+)?(ctrl\+)?(alt\+)?(shift\+)?([a-z0-9=\-[\]';\\,/.`]|return|tab|space|delete|backspace|escape|forwarddelete|home|end|pageup|pagedown|left|right|down|up|f[1-8])$/;
// Launcher, force quit, lock and log out: refused on the desktop too.
const forbidden = new Set(["cmd+space", "ctrl+space", "cmd+alt+escape", "cmd+ctrl+q", "cmd+shift+q", "cmd+alt+shift+q"]);
// Half of a surrogate pair is no text: the desktop cannot read such an answer.
const whole = (text: string) => !/\p{Surrogate}/u.test(text);
// What a keyboard cannot type and no screen can show as itself: private use (macOS keeps
// its arrow and function keys there), noncharacters, controls but tab and line ends. The
// form itself allows them (dispatch proof vectors); such a step is never offered or dispatched.
const untypable = /(?![\t\n\r])\p{Cc}|\p{Co}|\p{Noncharacter_Code_Point}/u;
const coordinate = z.number().int().nonnegative().max(65_535);

export const effectInputSchema = z.strictObject({
  kind: z.literal(kind),
  v: z.literal(effectInputVersion),
  approvalId: z.string().min(1).max(200).refine(whole).nullable(),
  actionHash: z.string().regex(/^v1:[0-9a-f]{64}$/).nullable(),
  app: z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/),
  op: z.enum(["click", "type", "key", "scroll"]),
  x: coordinate.nullable(),
  y: coordinate.nullable(),
  value: z.string().min(1).max(65_536).refine(whole),
  pngSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
}).refine(i => (i.op === "click") === (i.pngSha256 !== null))
  // A click names the approval that showed its picture. Everything else is
  // reviewed in the execution grant itself, so there is no other approval to name.
  .refine(i => (i.op === "click") === (i.approvalId !== null) && (i.op === "click") === (i.actionHash !== null))
  // A click's value is the preview revision the desktop took the picture under.
  .refine(i => i.op !== "click" || /^[1-9][0-9]{0,15}$/.test(i.value))
  // What the desktop cannot carry out must not spend a grant: a scroll is "dx,dy" at a point, and one that moves nothing is none.
  .refine(i => i.op !== "scroll" || (/^(0|-?[1-9][0-9]{0,3}),(0|-?[1-9][0-9]{0,3})$/.test(i.value) &&
    i.value !== "0,0" && i.value.split(",").every(n => Math.abs(Number(n)) <= scrollMax)))
  .refine(i => i.op !== "key" || (combination.test(i.value) && !forbidden.has(i.value)))
  .refine(i => (i.op === "click" || i.op === "scroll") ? i.x !== null && i.y !== null : i.x === null && i.y === null);
export type EffectInput = z.infer<typeof effectInputSchema>;

export const isEffect = (input: unknown) => typeof input === "object" && input !== null && !Array.isArray(input) &&
  (input as { kind?: unknown }).kind === kind;

// A click has its own review: the phone shows its picture and point. A text,
// keys and a scroll are shown in the execution grant (effect-review.ts), so
// without grants, or longer than a person can be shown, they are never
// dispatched, released or signed.
const reviewable = (step: EffectInput) => step.op === "click" ||
  (process.env.EXECUTION_GRANTS === "true" && readable(step.value) && !(step.op === "type" && untypable.test(step.value)));

/** A supervised text, key or scroll: its grant must carry the readable review. */
export function readableStep(input: unknown): EffectInput | null {
  const parsed = effectInputSchema.safeParse(input);
  return parsed.success && parsed.data.op !== "click" ? parsed.data : null;
}

// Whether the execution grant shows what this step does. Only a supervised text,
// key or scroll and a remote command (EK2-04) have a review in their grant; for
// anything else one must be absent.
export function grantShows(input: unknown, review: unknown): boolean {
  if (isRemoteExec(input)) return !remoteRefused(input) && commandShows(input, review);
  if (!isEffect(input)) return review === undefined;
  if (effectInputRefused(input)) return false;
  const step = readableStep(input);
  return step ? reviewShows(step, review) : review === undefined;
}

/** What a run's readers see of a step input. The text of a supervised effect may be
 * private: only the phone that is asked and the desktop that acts get it. */
export function publicStepInput(input: unknown): unknown {
  if (!isEffect(input)) return input;
  const { app, op } = input as { app?: unknown; op?: unknown };
  return { kind, app: typeof app === "string" ? app : null, op: typeof op === "string" ? op : null };
}

/** What a run's readers see of a step's saved messages: the calls of `computer_action` without their text, and no call with
 * the opaque reasoning data that is kept for its model (`carry`). */
export function publicTranscript(transcript: unknown): unknown {
  const saved = transcript as { messages?: unknown; wroteBy?: unknown } | null | undefined;
  if (!Array.isArray(saved?.messages)) return transcript;
  const { wroteBy: _authors, ...shown } = saved; // KOD-10: kept for the second reading only
  return { ...shown, messages: saved.messages.map((m: { toolCalls?: unknown } | null) => !Array.isArray(m?.toolCalls) ? m
    : { ...m, toolCalls: m.toolCalls.map((call: { name?: unknown; argumentsJson?: unknown; carry?: unknown } | null) => {
      if (!call || typeof call !== "object") return call;
      const { carry: _carry, ...c } = call;
      return c.name === "computer_action" ? { ...c, argumentsJson: JSON.stringify(auditToolInput(c.name, parsed(c.argumentsJson))) } : c;
    }) }) };
}
const parsed = (json: unknown): unknown => { try { return JSON.parse(String(json)); } catch { return null; } };

// A supervised effect in any form but version 2, a remote command in any form but
// the contract's (EK2-04), or one nobody can review. Plain step inputs are not
// this file's business.
export const effectInputRefused = (input: unknown) => {
  if (isRemoteExec(input)) return remoteRefused(input);
  if (!isEffect(input)) return false;
  const parsed = effectInputSchema.safeParse(input);
  return !parsed.success || !reviewable(parsed.data);
};

// The picture hash means something only if it is the one the phone approved.
// For a click the server therefore reads the review the phone signed
// (paired_approvals.review_json, visible to the pairing role only) and
// requires: this owner's live, unexpired, APPROVED, unspent
// `computer.click.v1` approval, the action hash the step names, the same app,
// point, preview revision and picture, and an assignment on the same computer
// (without an assignment the phone is never served a picture).
//
// One approval is one click: it serves only one effect that gets a consumed
// execution grant. `effectReviewed` asks early, before anybody is prompted.
// consumeExecutionGrant asks again inside the consuming transaction (`hold`):
// that first locks the approval's row, so a revoke is either seen or waits,
// and two effects under one approval go one after the other. The later one
// then finds the consumed grant of the earlier one and is refused, whatever
// the order the effects were dispatched or committed in.
//
// A text, keys and a scroll have no approval of their own: their review is the
// execution grant, checked wherever a grant is (grantShows), and that grant is
// consumed once by the same rule as every other.
export async function effectReviewedIn(tx: Prisma.TransactionClient, actor: Actor, computerId: string,
  effectId: string, input: unknown, hold: boolean): Promise<boolean> {
  if (!isEffect(input)) return !effectInputRefused(input);
  const parsed = effectInputSchema.safeParse(input);
  if (!parsed.success || !reviewable(parsed.data)) return false;
  if (parsed.data.op !== "click") return true;
  const step = parsed.data;
  // A statement of its own: the read below must start after the lock is held.
  if (hold) await tx.$queryRaw`SELECT approval_id FROM paired_approvals WHERE approval_id = ${step.approvalId}
    AND tenant_id = ${actor.tenantId} AND recipient_user_id = ${actor.userId} FOR UPDATE`;
  const [row] = await tx.$queryRaw<{ review: string | null; actionHash: string; runId: string; expiresAt: Date; now: Date }[]>`
    SELECT b.review_json AS review, b.action_hash AS "actionHash", b.run_id AS "runId",
      b.expires_at AS "expiresAt", clock_timestamp() AS now
    FROM paired_approvals b JOIN approvals a ON a.id = b.approval_id AND a.tenant_id = b.tenant_id
    WHERE b.approval_id = ${step.approvalId} AND b.tenant_id = ${actor.tenantId}
      AND b.recipient_user_id = ${actor.userId} AND b.surface = 'desktop' AND b.revoked_at IS NULL
      AND a.action_hash = b.action_hash AND a.status = 'APPROVED' AND a.consumed_at IS NULL`;
  if (!row?.review || row.actionHash !== step.actionHash || row.expiresAt <= row.now) return false;
  const named = await scoped(actor.tenantId, app => app.$queryRaw<{ id: string; assignmentId: string }[]>`
    SELECT e.id::text AS id, x.id::text AS "assignmentId" FROM execution_effects e
    JOIN execution_assignments x ON x.id = e.assignment_id AND x.tenant_id = e.tenant_id
    JOIN run_steps s ON s.id = x.step_id
    WHERE e.tenant_id = ${actor.tenantId} AND s.input->>'kind' = ${kind} AND s.input->>'approvalId' = ${step.approvalId}`);
  if (!named.some(e => e.id === effectId)) return false;
  // An assignment has one effect, and its execution grant names it as local task.
  const others = named.filter(e => e.id !== effectId).map(e => e.assignmentId);
  if (others.length && await tx.pairedApproval.findFirst({ where: { tenantId: actor.tenantId, localTaskId: { in: others },
    approval: { tenantId: actor.tenantId, consumedAt: { not: null } } }, select: { approvalId: true } })) return false;
  try {
    const body = JSON.parse(row.review) as { input?: unknown };
    // Rebuilt as a click review: another tool, tenant, run or shape gives other bytes.
    const action = computerAction(actor.tenantId, row.runId, body.input);
    if (canonicalAction(action) !== row.review || computeActionHash(action) !== row.actionHash) return false;
    const click = action.input as { bundleId: string; x: number; y: number; revision: number; pngSha256: string; expiresAtMs: number;
      assignment?: { computerId: string } };
    return row.now.getTime() < click.expiresAtMs && click.bundleId === step.app && click.x === step.x && click.y === step.y &&
      String(click.revision) === step.value && click.pngSha256 === step.pngSha256 && click.assignment?.computerId === computerId;
  } catch {
    return false;
  }
}

export async function effectReviewed(transaction: AuthorityTransaction, actor: Actor, computerId: string,
  effectId: string, input: unknown): Promise<boolean> {
  if (!isEffect(input)) return !effectInputRefused(input);
  if (effectInputRefused(input)) return false;
  return runWithTenant(actor.tenantId, () =>
    transaction(tx => effectReviewedIn(tx, actor, computerId, effectId, input, false)));
}
