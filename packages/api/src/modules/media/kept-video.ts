/**
 * The video of a paid call. Runway answers with a task and is done minutes later; its addresses for the video end after a day or two and
 * are not for showing (docs.dev.runwayml.com/assets/outputs). So a row in `media_assets` waits from the start, under the id the agent
 * got, and this pass fetches the video into it: once, free of charge, with the company's own key. From then on it is like a picture:
 * 30 days, for the members of its company. While it waits, `mime` says when the next look is due, and changing that value is also how
 * one server claims the row: two never fetch the same video, and a claim that nobody finishes lapses.
 */
import { prisma } from "../../lib/db";
import { errorForLog } from "../../lib/error-log";
import { logger } from "../../lib/logger";
import { safeExternalFetch, SsrfResponseTooLargeError } from "../../lib/ssrf";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { callProvider, readProviderJson, RUNWAY_VERSION } from "../agent/paid-tools";
import { getActiveIntegration } from "../integration/checker";
import { keep, type KeptMedia, type Owner, VIDEO_FAILED, VIDEO_TOO_LARGE, VIDEO_WAITING } from "./media-assets";

const MINUTE_MS = 60_000;
/** The most that one answer of `safeExternalFetch` may hold. The limit is not raised, because of memory. */
export const VIDEO_MAX_BYTES = 16 * 1024 * 1024;
const STATUS_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 2 * MINUTE_MS;
/** Longer than both limits together. */
const CLAIM_MS = 5 * MINUTE_MS;
/** A video takes minutes: a look every minute for an hour, then every quarter of an hour, and none after a day. */
const OFTEN_FOR_MS = 60 * MINUTE_MS;
const GIVE_UP_MS = 24 * 60 * MINUTE_MS;
const KEEP_MS = 30 * 24 * 60 * MINUTE_MS;
const PER_PASS = 20;
const NOT_FINISHED = "not finished";
const TASK_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** Thirteen digits, so that the order of the texts is the order of the times. */
const waitingUntil = (time: number) => `${VIDEO_WAITING};next=${time}`;

/** The row that the video of this task will fill. Null: the id is none, or the company is not one of this tenant. */
export async function awaitVideo(owner: Owner, taskId: string): Promise<KeptMedia | null> {
  return TASK_ID.test(taskId) ? keep(owner, waitingUntil(Date.now() + MINUTE_MS), Buffer.from(taskId)) : null;
}

const kind = (err: unknown) => err instanceof Error ? [err.name, (err as { code?: unknown }).code].filter(Boolean).join(" ") : "unknown";

type Look = { bytes: Buffer<ArrayBuffer> } | { failed: string; mime?: typeof VIDEO_TOO_LARGE } | { later: string };

async function look(companyId: string, taskId: string): Promise<Look> {
  const creds = await getActiveIntegration(companyId, "RUNWAY");
  if (!creds) return { later: "no key" };
  const call = await callProvider(`https://api.dev.runwayml.com/v1/tasks/${taskId}`,
    { headers: { Authorization: `Bearer ${creds.apiKey}`, "X-Runway-Version": RUNWAY_VERSION } }, STATUS_TIMEOUT_MS);
  // Deleted there: it does not come back. Anything else may be another answer the next time.
  if (!call.ok) return call.failure.httpStatus === 404 ? { failed: "no such task" } : { later: call.failure.error };
  const answer = await readProviderJson(call.response);
  if (!answer.ok) return { later: answer.failure.error };
  const { status, output } = answer.data;
  if (status === "FAILED" || status === "CANCELLED") return { failed: `the task is ${status}` };
  if (status !== "SUCCEEDED") return { later: NOT_FINISHED };
  const address: unknown = Array.isArray(output) ? output[0] : undefined;
  if (typeof address !== "string") return { failed: "the finished task has no video" };
  return download(address);
}

/** The address comes from an answer, so only a public https one is asked, without the key and without a redirect. */
async function download(address: string): Promise<Look> {
  let response: Response;
  try {
    response = await safeExternalFetch(address, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) },
      { requireHttps: true, maxRedirects: 0, maxResponseBytes: VIDEO_MAX_BYTES, tenantEgress: { purpose: "integration" } });
  } catch (err) {
    if (err instanceof SsrfResponseTooLargeError) return { failed: "the video is larger than can be kept", mime: VIDEO_TOO_LARGE };
    // Only the host is named, which an egress rule may need: the rest of the address opens the video for whoever has it.
    return { later: `${URL.canParse(address) ? new URL(address).hostname : "no address"}: ${kind(err)}` };
  }
  if (!response.ok) return { later: `the video answered HTTP ${response.status}` };
  const bytes = Buffer.from(await response.arrayBuffer());
  return bytes.subarray(4, 8).toString("latin1") === "ftyp" ? { bytes } : { failed: "the answer is no MP4" };
}

interface Row { id: string; tenantId: string; companyId: string; mime: string; bytes: Uint8Array; createdAt: Date }

async function fetchOne(row: Row): Promise<void> {
  const { id, tenantId, companyId } = row;
  const claim = waitingUntil(Date.now() + CLAIM_MS);
  const change = async (from: string, data: { mime: string; bytes?: Buffer<ArrayBuffer>; sizeBytes?: number; expiresAt?: Date }) =>
    (await prisma.mediaAsset.updateMany({ where: { id, tenantId, mime: from }, data })).count === 1;
  if (!await change(row.mime, { mime: claim })) return;

  let seen = await look(companyId, Buffer.from(row.bytes).toString()).catch((err: unknown): Look => ({ later: kind(err) }));
  const age = Date.now() - row.createdAt.getTime();
  if ("later" in seen && age > GIVE_UP_MS) seen = { failed: `after a day: ${seen.later}` };

  if ("bytes" in seen) {
    await change(claim, { mime: "video/mp4", bytes: seen.bytes, sizeBytes: seen.bytes.length, expiresAt: new Date(Date.now() + KEEP_MS) });
  } else if ("failed" in seen) {
    logger.warn({ mediaId: id, reason: seen.failed }, "a video will not come");
    // Too large is final: the row keeps nothing.
    await change(claim, seen.mime === VIDEO_TOO_LARGE ? { mime: VIDEO_TOO_LARGE, bytes: Buffer.alloc(0), sizeBytes: 0 } : { mime: VIDEO_FAILED });
  } else {
    if (seen.later !== NOT_FINISHED) logger.warn({ mediaId: id, reason: seen.later }, "a video could not be fetched, it is tried again");
    await change(claim, { mime: waitingUntil(Date.now() + (age < OFTEN_FOR_MS ? MINUTE_MS : 15 * MINUTE_MS)) });
  }
}

/** One look at every video that is due, one after the other: each can be as large as `VIDEO_MAX_BYTES`. */
export async function fetchFinishedVideos(): Promise<void> {
  const due = await runWithoutTenant("cron:kept-video", async () => await prisma.mediaAsset.findMany({
    where: { mime: { startsWith: VIDEO_WAITING, lte: waitingUntil(Date.now()) } },
    orderBy: { mime: "asc" }, take: PER_PASS,
    select: { id: true, tenantId: true, companyId: true, mime: true, bytes: true, createdAt: true },
  }));
  for (const row of due) {
    await runWithTenant(row.tenantId, () => fetchOne(row))
      .catch((err: unknown) => logger.error({ mediaId: row.id, errInfo: errorForLog(err) }, "a video could not be kept, it is tried again"));
  }
}

let timer: NodeJS.Timeout | null = null;
let running = false;

function tick(): void {
  if (running) return;
  running = true;
  void fetchFinishedVideos()
    .catch((err) => logger.error({ err }, "waiting videos could not be read, it is tried again in a minute"))
    .finally(() => { running = false; });
}

export function initVideoFetch(): void {
  if (timer) return;
  timer = setInterval(tick, MINUTE_MS);
  timer.unref();
}

export function stopVideoFetch(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
