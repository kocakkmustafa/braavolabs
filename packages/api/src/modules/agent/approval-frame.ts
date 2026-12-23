import { createHash } from "node:crypto";
import { z } from "zod";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import type { readPairedReview } from "../../lib/paired-outbox";
import { computeActionHash } from "../approval/exact-action";
import type { Scope } from "../device-pairing/contract";
import { computerAction, type Ticket } from "./computer-step";
import { FRAME_MAX_BYTES, FRAME_MAX_TTL_MS, type FrameRecord, type FrameStore } from "./approval-frame-store";

// BIL-05 platform. One redacted frame for one paired computer-click grant.
// The desktop owner session deposits the exact PNG whose SHA-256 is the
// signed click's pngSha256. Only the claimed phone session of that grant can
// read it, and only while the grant, both paired sessions and the execution
// assignment named in the signed click are live. Contract: approval-frame.md.
export const FRAME_VERSION = "approval-frame.v1";
export const framesEnabled = () =>
  process.env.APPROVAL_FRAMES === "true" &&
  process.env.PAIRED_PHONE_DECISIONS === "true" &&
  process.env.PAIRED_APPROVAL_OUTBOX === "true" &&
  process.env.EXACT_ACTION_APPROVAL === "true" &&
  process.env.RUN_EXECUTION_HOST === "true" &&
  process.env.COMPUTER_ASSIGNMENTS === "true";

export const approvalIdSchema = z.string().regex(/^p16_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
const base64 = z
  .string()
  .min(8)
  .max(Math.ceil(FRAME_MAX_BYTES / 3) * 4)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/);
export const depositSchema = z.strictObject({
  approvalId: approvalIdSchema,
  mediaType: z.literal("image/png"),
  // The producer attests it masked secrets before hashing. The platform
  // additionally refuses any metadata chunk (text, EXIF, time, ICC, ...).
  redacted: z.literal(true),
  pngBase64: base64,
});
export const approvalRefSchema = z.strictObject({ approvalId: approvalIdSchema });

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const FRAME_MAX_SIDE = 2048;
// Pixels only. Every ancillary chunk has a fixed or bounded size so none can
// smuggle text, location, time or a profile. Anything else is refused.
const CHUNK_LENGTH: Record<string, (n: number) => boolean> = {
  IHDR: (n) => n === 13,
  PLTE: (n) => n >= 3 && n <= 768 && n % 3 === 0,
  tRNS: (n) => n >= 1 && n <= 256,
  sRGB: (n) => n === 1,
  pHYs: (n) => n === 9,
  IDAT: (n) => n >= 1,
  IEND: (n) => n === 0,
};
// 8-bit gray, RGB, palette, gray+alpha or RGBA; deflate, adaptive filter, no interlace.
const COLOR_TYPES = new Set([0, 2, 3, 4, 6]);

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Buffer, start: number, end: number) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Structural check only: signature, CRC of every chunk, one IHDR first with
// allowed fields, PLTE only for palette images, consecutive IDATs, IEND last,
// no trailing bytes, bounded dimensions. Never decodes pixel data.
export function inspectPng(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 57 || bytes.length > FRAME_MAX_BYTES || !bytes.subarray(0, 8).equals(SIGNATURE)) return null;
  let offset = 8;
  let size: { width: number; height: number } | null = null;
  let colorType = -1;
  let idat: "none" | "open" | "closed" = "none";
  const seen = new Set<string>();
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const next = offset + 12 + length;
    if (next > bytes.length || !Object.hasOwn(CHUNK_LENGTH, type) || !CHUNK_LENGTH[type](length)) return null;
    if (bytes.readUInt32BE(next - 4) !== crc32(bytes, offset + 4, next - 4)) return null;
    if (type !== "IDAT" && seen.has(type)) return null;
    if ((offset === 8) !== (type === "IHDR")) return null;
    if (type === "IHDR") {
      const width = bytes.readUInt32BE(offset + 8);
      const height = bytes.readUInt32BE(offset + 12);
      const [depth, color, compression, filter, interlace] = bytes.subarray(offset + 16, offset + 21);
      if (
        width < 1 ||
        height < 1 ||
        width > FRAME_MAX_SIDE ||
        height > FRAME_MAX_SIDE ||
        depth !== 8 ||
        !COLOR_TYPES.has(color) ||
        compression !== 0 ||
        filter !== 0 ||
        interlace !== 0
      )
        return null;
      size = { width, height };
      colorType = color;
    }
    if (type === "PLTE" && (colorType !== 3 || idat !== "none")) return null;
    if ((type === "tRNS" || type === "sRGB" || type === "pHYs") && idat !== "none") return null;
    if (type === "IDAT") {
      if (idat === "closed") return null;
      idat = "open";
    } else if (idat === "open") idat = "closed";
    seen.add(type);
    offset = next;
    if (type === "IEND") break;
  }
  return size && idat === "closed" && seen.has("IEND") && (colorType !== 3 || seen.has("PLTE")) && offset === bytes.length ? size : null;
}

export const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export type AssignmentProbe = Readonly<{
  tenantId: string;
  userId: string;
  // The grant's company and pipeline: the host run must belong to both.
  companyId: string;
  pipelineId: string;
  assignmentId: string;
  computerId: string;
  connectionId: string;
  sessionId: string;
  runId: string;
  stepId: string;
  attemptMs: number;
  revision: number;
}>;

export interface FrameDeps {
  // Pairing-role committing executor (same as paired approvals).
  transaction: AuthorityTransaction;
  store: FrameStore;
  readReview: typeof readPairedReview;
  // DB clock inside the pairing transaction.
  clock(tx: Parameters<Parameters<AuthorityTransaction>[0]>[0]): Promise<Date>;
  // Independent tenant-role read: the assignment is live, unended, at this
  // exact revision, on this computer and connection, and its host run (same
  // company and pipeline) and step are still running. Writes nothing (share
  // locks only), never renews or advances it.
  liveAssignment(probe: AssignmentProbe): Promise<boolean>;
}

type Step = Ticket["step"];

type Review = NonNullable<Awaited<ReturnType<typeof readPairedReview>>>;
type Click = { binding: Review["binding"]; step: Step & { assignment: NonNullable<Step["assignment"]> } };

// The locked grant must be this phone's claimed desktop click with a signed
// execution assignment. Everything later shown or compared comes from here.
function signedClick(review: Review, approvalId: string, tenantId: string, userId: string, phoneSessionId: string): Click | null {
  const { binding: b, action } = review;
  if (
    b.approvalId !== approvalId ||
    b.tenantId !== tenantId ||
    b.recipientUserId !== userId ||
    b.phoneSessionId !== phoneSessionId ||
    b.ownerSessionId === phoneSessionId ||
    !b.claimedAt ||
    b.revokedAt ||
    b.surface !== "desktop" ||
    action.type !== "SPEND" ||
    action.toolName !== "computer.click.v1" ||
    action.tenantId !== tenantId ||
    action.runId !== b.runId ||
    computeActionHash(action) !== b.actionHash
  )
    return null;
  let step: Step;
  try {
    step = computerAction(b.tenantId, b.runId, action.input).input as Step;
  } catch {
    return null;
  }
  // The approval run waits while a different host run executes the click.
  if (
    !step.assignment ||
    step.assignment.runId === b.runId ||
    step.localTaskId !== b.localTaskId ||
    step.localActionId !== b.localActionId ||
    step.relaySessionId !== b.relaySessionId
  )
    return null;
  return { binding: b, step: step as Click["step"] };
}

export function approvalFrames(deps: FrameDeps) {
  // Owner (desktop) side. The approval must be this owner session's own
  // unrevoked, pending desktop grant. Write once, expires with the grant.
  async function deposit(owner: Scope, body: unknown) {
    if (!framesEnabled()) return null;
    const parsed = depositSchema.safeParse(body);
    if (!parsed.success) return null;
    const bytes = Buffer.from(parsed.data.pngBase64, "base64");
    if (bytes.toString("base64") !== parsed.data.pngBase64) return null;
    const size = inspectPng(bytes);
    if (!size) return null;
    const { approvalId } = parsed.data;
    const record = await deps.transaction(async (tx) => {
      const binding = await tx.pairedApproval.findFirst({
        where: {
          approvalId,
          tenantId: owner.tenantId,
          recipientUserId: owner.userId,
          ownerSessionId: owner.sessionId,
          surface: "desktop",
          revokedAt: null,
        },
      });
      if (!binding || binding.phoneSessionId === owner.sessionId) return null;
      const grant = await tx.approval.findFirst({
        where: {
          id: approvalId,
          tenantId: owner.tenantId,
          runId: binding.runId,
          actionHash: binding.actionHash,
          status: "PENDING",
          decidedAt: null,
          consumedAt: null,
        },
        select: { nonce: true, expiresAt: true },
      });
      if (!grant?.nonce || !grant.expiresAt) return null;
      // The phone scope comes from the stored binding, never the request: the
      // same locked review the phone will read, so a stale or foreign frame is
      // refused here instead of silently occupying the single slot.
      const review = await deps.readReview(
        tx,
        { tenantId: owner.tenantId, userId: owner.userId, sessionId: binding.phoneSessionId },
        approvalId,
      );
      const click = review && signedClick(review, approvalId, owner.tenantId, owner.userId, binding.phoneSessionId);
      if (
        !click ||
        review.nonce !== grant.nonce ||
        click.binding.ownerSessionId !== owner.sessionId ||
        click.step.pngSha256 !== sha256(bytes)
      )
        return null;
      const now = (await deps.clock(tx)).getTime();
      const expiresAtMs = Math.min(binding.expiresAt.getTime(), grant.expiresAt.getTime(), click.step.expiresAtMs, now + FRAME_MAX_TTL_MS);
      if (!(click.step.capturedAtMs <= now && now < expiresAtMs)) return null;
      const record = {
        v: 1,
        tenantId: owner.tenantId,
        approvalId,
        ownerSessionId: owner.sessionId,
        phoneSessionId: binding.phoneSessionId,
        actionHash: binding.actionHash,
        nonce: grant.nonce,
        sha256: click.step.pngSha256,
        ...size,
        pngBase64: parsed.data.pngBase64,
        depositedAtMs: now,
        expiresAtMs,
      } satisfies FrameRecord;
      // Still under the lock of the grant: a decision comes before this or removes the picture after it.
      return (await deps.store.put(record, expiresAtMs - now)) ? record : null;
    });
    if (!record) return null;
    return { version: FRAME_VERSION, approvalId, pngSha256: record.sha256, expiresAtMs: record.expiresAtMs };
  }

  // Owner withdraws its frame (new capture, Stop, handoff, cancellation).
  async function revoke(owner: Scope, body: unknown) {
    if (!framesEnabled()) return null;
    const parsed = approvalRefSchema.safeParse(body);
    if (!parsed.success) return null;
    const { approvalId } = parsed.data;
    // Only the grant's own owner session may withdraw, whether or not a frame
    // is held (no existence oracle). Revoked or decided grants still qualify.
    const mine = await deps.transaction((tx) =>
      tx.pairedApproval.findFirst({
        where: { approvalId, tenantId: owner.tenantId, recipientUserId: owner.userId, ownerSessionId: owner.sessionId },
        select: { approvalId: true },
      }),
    );
    if (mine?.approvalId !== approvalId) return null;
    await deps.store.remove(owner.tenantId, approvalId);
    return { version: FRAME_VERSION, approvalId: parsed.data.approvalId, revoked: true as const };
  }

  // Phone side. Everything shown comes from the locked grant and the signed
  // click, never from the frame record or the request body.
  async function read(phone: Scope, approvalId: string) {
    if (!framesEnabled() || !approvalIdSchema.safeParse(approvalId).success) return null;
    const bound = await deps.transaction(async (tx) => {
      const review = await deps.readReview(tx, phone, approvalId);
      if (!review) {
        // A revoked or decided grant retires its frame at once.
        const retired = await tx.pairedApproval.findFirst({
          where: {
            approvalId,
            tenantId: phone.tenantId,
            recipientUserId: phone.userId,
            phoneSessionId: phone.sessionId,
            OR: [{ revokedAt: { not: null } }, { approval: { status: { not: "PENDING" } } }],
          },
          select: { approvalId: true },
        });
        return retired ? ("retired" as const) : null;
      }
      const click = signedClick(review, approvalId, phone.tenantId, phone.userId, phone.sessionId);
      if (!click) return null;
      const { binding: b, step } = click;
      const { assignment } = step;
      const { nonce, deviceId, keyId } = review;
      const record = await deps.store.get(phone.tenantId, approvalId);
      if (!record) return null;
      const bytes = Buffer.from(record.pngBase64, "base64");
      if (
        record.approvalId !== approvalId ||
        record.tenantId !== b.tenantId ||
        record.phoneSessionId !== phone.sessionId ||
        record.ownerSessionId !== b.ownerSessionId ||
        record.actionHash !== b.actionHash ||
        record.nonce !== nonce ||
        record.sha256 !== step.pngSha256 ||
        sha256(bytes) !== step.pngSha256
      )
        return "mismatch" as const;
      const now = (await deps.clock(tx)).getTime();
      const expiresAtMs = Math.min(record.expiresAtMs, b.expiresAt.getTime(), step.expiresAtMs);
      if (!(step.capturedAtMs <= now && now < expiresAtMs)) return null;
      return { b, step, assignment, record, nonce, deviceId, keyId, expiresAtMs, now };
    });
    if (bound === "retired" || bound === "mismatch") {
      await deps.store.remove(phone.tenantId, approvalId);
      return null;
    }
    if (!bound) return null;
    const { b, step, assignment, record, nonce, deviceId, keyId, expiresAtMs, now } = bound;
    const live = await deps
      .liveAssignment(
        Object.freeze({
          tenantId: b.tenantId,
          userId: b.recipientUserId,
          companyId: b.companyId,
          pipelineId: b.pipelineId,
          assignmentId: step.localTaskId,
          computerId: assignment.computerId,
          connectionId: assignment.connectionId,
          sessionId: assignment.sessionId,
          runId: assignment.runId,
          stepId: assignment.stepId,
          attemptMs: assignment.attemptMs,
          revision: assignment.revision,
        }),
      )
      .catch(() => false);
    // Revocation may land while the assignment is read: serve only if the
    // same record is still held and still unexpired.
    const still = live ? await deps.store.get(phone.tenantId, approvalId) : null;
    if (!live || !still || still.sha256 !== record.sha256 || still.depositedAtMs !== record.depositedAtMs || Date.now() >= expiresAtMs)
      return null;
    return {
      version: FRAME_VERSION,
      // DB clock read in the review transaction, for the phone's countdown.
      serverNowMs: now,
      frame: {
        mediaType: "image/png" as const,
        pngBase64: record.pngBase64,
        pngSha256: record.sha256,
        width: record.width,
        height: record.height,
        expiresAtMs,
      },
      // Same keys as mobile lib/computerPreview.ts Binding.
      binding: {
        ownerSessionId: b.ownerSessionId,
        phoneSessionId: b.phoneSessionId,
        nonce,
        tenantId: b.tenantId,
        userId: b.recipientUserId,
        deviceId,
        keyId,
        approvalId,
        runId: b.runId,
        pipelineId: b.pipelineId,
        companyId: b.companyId,
        relaySessionId: step.relaySessionId,
        computerSessionId: step.computerSessionId,
        localTaskId: step.localTaskId,
        localActionId: step.localActionId,
        computerId: assignment.computerId,
        connectionId: assignment.connectionId,
        sessionId: assignment.sessionId,
        assignmentRunId: assignment.runId,
        stepId: assignment.stepId,
        attemptMs: assignment.attemptMs,
        assignmentRevision: assignment.revision,
        revision: step.revision,
        windowId: step.windowId,
        windowTitle: step.windowTitle ?? "",
        background: step.background === true,
        capturedAtMs: step.capturedAtMs,
        expiresAtMs: step.expiresAtMs,
        grantExpiresAtMs: b.expiresAt.getTime(),
        bundleId: step.bundleId,
        actionHash: b.actionHash,
        pngSha256: step.pngSha256,
        x: step.x,
        y: step.y,
        pointsWidth: step.pointsWidth,
        pointsHeight: step.pointsHeight,
        op: step.op,
      },
      // Verified in this request: the locked grant, its claimed phone session,
      // the owner session and enrolled key (readPairedReview), and the live
      // assignment at the signed revision. Not a decision or spend authority.
      scope: { pairedSession: "verified" as const, assignment: "live" as const },
    };
  }

  return { deposit, revoke, read };
}
