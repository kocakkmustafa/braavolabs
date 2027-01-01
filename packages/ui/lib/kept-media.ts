/**
 * What the paid tools of an agent keep for 30 days: pictures, sounds and videos, from the tool answers of GET /runs/:id.
 * The file itself comes from GET /media/assets/:id with the session: 409 still being made, 410 will not come (`details.reason` TOO_LARGE: made, but too large to be kept),
 * 404 not kept (any more) or not of this company.
 */
export type MediaKind = "picture" | "sound" | "video";
export type KeptMediaView = { id: string; kind: MediaKind; step: string; until: string | null };

const TOOLS: Record<string, MediaKind> = { generate_image: "picture", text_to_speech: "sound", generate_video: "video" };
/** Only these are drawn, and what they are. A file of another type is not opened. */
const TYPES: Record<string, { kind: MediaKind; ending: string }> = {
  "image/jpeg": { kind: "picture", ending: "jpg" }, "audio/mpeg": { kind: "sound", ending: "mp3" }, "video/mp4": { kind: "video", ending: "mp4" },
};
const own = <V,>(map: Record<string, V>, key: unknown): V | null => (typeof key === "string" && Object.hasOwn(map, key) ? map[key]! : null);

/** The id of a kept file in a stored answer, a draft or an approval; null for everything that is none. */
export function mediaIdOf(value: unknown): string | null {
  const id = value && typeof value === "object" ? (value as { mediaId?: unknown }).mediaId : null;
  return typeof id === "string" && /^[a-z0-9]{1,64}$/i.test(id) ? id : null;
}

/** Everything the steps of a run made, in their order, each once. */
export function keptMedia(run: unknown): KeptMediaView[] {
  const list = (value: unknown) => (Array.isArray(value) ? value : []) as Record<string, unknown>[];
  const found = new Map<string, KeptMediaView>();
  for (const step of list((run as { steps?: unknown } | null)?.steps)) for (const call of list(step?.toolCalls)) {
    const kind = own(TOOLS, call?.toolName);
    const id = mediaIdOf(call?.output);
    if (!kind || !id || call.status !== "COMPLETED" || found.has(id)) continue;
    const until = (call.output as { expiresAt?: unknown }).expiresAt;
    found.set(id, { id, kind, step: String(step.name ?? ""), until: typeof until === "string" && Number.isFinite(Date.parse(until)) ? until : null });
  }
  return [...found.values()];
}

export const fileType = (blob: Blob) => own(TYPES, blob.type.split(";")[0]!.trim().toLowerCase());

/** The words for a file that did not come (`app.keptMedia`). */
export function whyNot(error: unknown): "making" | "failed" | "tooLarge" | "gone" | "error" {
  const { status, code, mediaReason } = (error ?? {}) as { status?: unknown; code?: unknown; mediaReason?: unknown };
  return code === "MEDIA_NOT_READY" ? "making" : code === "MEDIA_FAILED" ? (mediaReason === "TOO_LARGE" ? "tooLarge" : "failed") : status === 404 ? "gone" : "error";
}
