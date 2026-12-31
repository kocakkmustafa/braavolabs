/**
 * Pictures an agent made (`media_assets`). OpenAI's present image models answer with the picture itself, not with an address, so
 * the server keeps it: 30 days (the column's default), for the members of the company it was made for, behind the sign-in.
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

export interface KeptPicture { mediaId: string; mime: string; sizeBytes: number; expiresAt: Date }

/** Keeps one JPEG. Null when it is none, is larger than 10 MB, or the company is not one of this tenant. */
export async function keepPicture({ tenantId, companyId }: { tenantId: string; companyId: string }, base64: string): Promise<KeptPicture | null> {
  if (base64.length > Math.ceil(MEDIA_MAX_BYTES / 3) * 4) return null;
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > MEDIA_MAX_BYTES || !bytes.subarray(0, 3).equals(JPEG_START)) return null;
  return runWithTenant(tenantId, () => tenantTx(async (tx) => {
    if (!await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { id: true } })) return null;
    const { id: mediaId, ...row } = await tx.mediaAsset.create({
      data: { tenantId, companyId, mime: "image/jpeg", sizeBytes: bytes.length, bytes },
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
