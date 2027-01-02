/**
 * Pictures and sounds an agent made (`media_assets`). OpenAI's present image models and ElevenLabs answer with the picture or the
 * sound itself, not with an address, so the server keeps it: 30 days (the column's default), for the members of the company it was made for, behind the sign-in.
 * A video comes minutes later: its row waits until `kept-video.ts` has fetched it.
 */
import type { Request, Response, NextFunction } from "express";
import { memberCompany } from "../../lib/company-scope";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { AppError } from "../../middleware/error";

export const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const JPEG_START = Buffer.from([0xff, 0xd8, 0xff]);
/** An MP3 begins with an ID3 tag, or with the first frame of its layer (MPEG 1, 2 or 2.5, layer III). */
const isMp3 = (b: Buffer) => b.subarray(0, 3).toString("latin1") === "ID3" || (b[0] === 0xff && (b[1] & 0xe6) === 0xe2);

/** The type of a row whose video is still being made (then `;next=` and the time of the next look), and of one that will not come. Their bytes are the provider's task id, never sent. */
export const VIDEO_WAITING = "application/x-video-waiting";
export const VIDEO_FAILED = "application/x-video-failed";
/** One that was made, and is larger than can be kept here. Its row holds no bytes. */
export const VIDEO_TOO_LARGE = "application/x-video-too-large";

export interface Owner { tenantId: string; companyId: string }
export interface KeptMedia { mediaId: string; mime: string; sizeBytes: number; expiresAt: Date }

/** Keeps one JPEG. Null when it is none, is larger than 10 MB, or the company is not one of this tenant. */
export async function keepPicture(owner: Owner, base64: string): Promise<KeptMedia | null> {
  if (base64.length > Math.ceil(MEDIA_MAX_BYTES / 3) * 4) return null;
  const bytes = Buffer.from(base64, "base64");
  return bytes.subarray(0, 3).equals(JPEG_START) ? keep(owner, "image/jpeg", bytes) : null;
}

/** Keeps one MP3. Null when it is none, is larger than 10 MB, or the company is not one of this tenant. */
export async function keepSound(owner: Owner, bytes: Buffer<ArrayBuffer>): Promise<KeptMedia | null> {
  return isMp3(bytes) ? keep(owner, "audio/mpeg", bytes) : null;
}

/** One kept JPEG of this very company, as base64. Null: none, of another kind, or past its day. */
export async function keptPicture({ tenantId, companyId }: Owner, mediaId: string): Promise<string | null> {
  const row = await runWithTenant(tenantId, async () => await prisma.mediaAsset.findFirst({
    where: { id: mediaId, tenantId, companyId, mime: "image/jpeg", expiresAt: { gt: new Date() } }, select: { bytes: true },
  }));
  return row && Buffer.from(row.bytes).toString("base64");
}

/** The size in bytes of what `keptPicture` would answer. */
export async function keptPictureSize({ tenantId, companyId }: Owner, mediaId: string): Promise<number | null> {
  const row = await runWithTenant(tenantId, async () => await prisma.mediaAsset.findFirst({
    where: { id: mediaId, tenantId, companyId, mime: "image/jpeg", expiresAt: { gt: new Date() } }, select: { sizeBytes: true },
  }));
  return row && row.sizeBytes;
}

/** Whether a post of this company may carry it: a kept picture, or a video that is there or on its way. */
export async function canBePosted({ tenantId, companyId }: Owner, mediaId: string): Promise<boolean> {
  return !!await runWithTenant(tenantId, async () => await prisma.mediaAsset.findFirst({
    where: { id: mediaId, tenantId, companyId, expiresAt: { gt: new Date() }, OR: [{ mime: { in: ["image/jpeg", "video/mp4"] } }, { mime: { startsWith: VIDEO_WAITING } }] },
    select: { id: true },
  }));
}

export async function keep({ tenantId, companyId }: Owner, mime: string, bytes: Buffer<ArrayBuffer>): Promise<KeptMedia | null> {
  if (bytes.length > MEDIA_MAX_BYTES) return null;
  return runWithTenant(tenantId, () => tenantTx(async (tx) => {
    if (!await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { id: true } })) return null;
    const { id: mediaId, ...row } = await tx.mediaAsset.create({
      data: { tenantId, companyId, mime, sizeBytes: bytes.length, bytes },
      select: { id: true, mime: true, sizeBytes: true, expiresAt: true },
    });
    return { mediaId, ...row };
  }));
}

/** GET /media/assets/:id */
export async function openMediaAsset(req: Request, res: Response, next: NextFunction) {
  try {
    const { tenantId, userId } = req.auth!;
    const asset = await prisma.mediaAsset.findFirst({
      where: { id: String(req.params.id), tenantId, expiresAt: { gt: new Date() }, company: memberCompany({ tenantId, userId }) },
      select: { mime: true, bytes: true },
    });
    if (!asset) throw new AppError(404, "Media not found");
    if (asset.mime.startsWith(VIDEO_WAITING)) throw new AppError(409, "The video is still being made.", undefined, "MEDIA_NOT_READY");
    if (asset.mime === VIDEO_FAILED) throw new AppError(410, "The video could not be made or fetched.", undefined, "MEDIA_FAILED");
    // The same code, so that every client knows that it will not come; `reason` is for one that can say why.
    if (asset.mime === VIDEO_TOO_LARGE) throw new AppError(410, "The video was made, but it is larger than can be kept here (16 MB).", { reason: "TOO_LARGE" }, "MEDIA_FAILED");
    res.set({ "Content-Type": asset.mime, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store", "Content-Disposition": "inline" });
    res.end(Buffer.from(asset.bytes));
  } catch (err) { next(err); }
}

/** Deletes what is past its day, in every workspace. Returns how many. */
export function deleteExpiredMedia(): Promise<number> {
  return runWithoutTenant("cron:media-assets", async () =>
    (await prisma.mediaAsset.deleteMany({ where: { expiresAt: { lte: new Date() } } })).count);
}

let timer: NodeJS.Timeout | null = null;

function tick(): void {
  void deleteExpiredMedia()
    .then((deleted) => { if (deleted) logger.info({ deleted }, "expired media deleted"); })
    .catch((err) => logger.error({ err }, "expired media could not be deleted, it is tried again in an hour"));
}

/** Runs at once too, so that a server restarted every hour still does it. */
export function initMediaSweep(): void {
  if (timer) return;
  timer = setInterval(tick, SWEEP_INTERVAL_MS);
  timer.unref();
  tick();
}

export function stopMediaSweep(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
