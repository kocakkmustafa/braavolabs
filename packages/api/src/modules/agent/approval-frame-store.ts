import { z } from "zod";

// BIL-05. Ephemeral holding place for one redacted approval frame. A frame
// lives at most 60 s and never outlives its paired grant. No database row,
// object storage, log line or notification ever carries the bytes.
export const FRAME_MAX_TTL_MS = 60_000;
export const FRAME_MAX_BYTES = 512 * 1024;

const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
export const frameRecordSchema = z.strictObject({
  v: z.literal(1),
  tenantId: id,
  approvalId: z.string().regex(/^p16_[a-f0-9-]{36}$/),
  ownerSessionId: id,
  phoneSessionId: id,
  actionHash: z.string().regex(/^v\d+:[a-f0-9]{64}$/),
  nonce: z.string().min(1).max(200),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  width: z.number().int().positive().max(2048),
  height: z.number().int().positive().max(2048),
  pngBase64: z
    .string()
    .min(1)
    .max(Math.ceil(FRAME_MAX_BYTES / 3) * 4),
  depositedAtMs: z.number().int().positive(),
  expiresAtMs: z.number().int().positive(),
});
export type FrameRecord = z.infer<typeof frameRecordSchema>;

export interface FrameStore {
  // Write once. A second deposit for the same grant never replaces the first.
  put(record: FrameRecord, ttlMs: number): Promise<boolean>;
  get(tenantId: string, approvalId: string): Promise<FrameRecord | null>;
  remove(tenantId: string, approvalId: string): Promise<void>;
}

export const frameKey = (tenantId: string, approvalId: string) => `approval-frame:v1:${tenantId}:${approvalId}`;

function ttlOk(ttlMs: number) {
  return Number.isSafeInteger(ttlMs) && ttlMs > 0 && ttlMs <= FRAME_MAX_TTL_MS;
}

export interface FrameRedis {
  set(key: string, value: string, px: "PX", ttl: number, nx: "NX"): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
}

export function redisFrameStore(redis: FrameRedis): FrameStore {
  return {
    async put(record, ttlMs) {
      if (!ttlOk(ttlMs)) return false;
      const value = frameRecordSchema.parse(record);
      return (await redis.set(frameKey(value.tenantId, value.approvalId), JSON.stringify(value), "PX", ttlMs, "NX")) === "OK";
    },
    async get(tenantId, approvalId) {
      const raw = await redis.get(frameKey(tenantId, approvalId));
      if (!raw) return null;
      try {
        const parsed = frameRecordSchema.safeParse(JSON.parse(raw));
        // A record from another tenant or grant is never served.
        return parsed.success && parsed.data.tenantId === tenantId && parsed.data.approvalId === approvalId ? parsed.data : null;
      } catch {
        return null;
      }
    },
    async remove(tenantId, approvalId) {
      await redis.del(frameKey(tenantId, approvalId));
    },
  };
}

/** The picture of a decided grant. Imported late: this file is also used without Redis. */
export async function dropFrame(tenantId: string, approvalId: string): Promise<void> {
  if (process.env.APPROVAL_FRAMES !== "true") return; // there never was one
  const { redis } = await import("../../lib/redis");
  await redisFrameStore(redis as unknown as FrameRedis).remove(tenantId, approvalId);
}

// Tests and single-process harnesses only.
export function memoryFrameStore(clock: () => number = Date.now): FrameStore {
  const rows = new Map<string, { record: FrameRecord; until: number }>();
  const live = (key: string) => {
    const row = rows.get(key);
    if (row && row.until <= clock()) rows.delete(key);
    return rows.get(key);
  };
  return {
    async put(record, ttlMs) {
      if (!ttlOk(ttlMs)) return false;
      const value = frameRecordSchema.parse(record);
      const key = frameKey(value.tenantId, value.approvalId);
      if (live(key)) return false;
      rows.set(key, { record: value, until: clock() + ttlMs });
      return true;
    },
    async get(tenantId, approvalId) {
      return live(frameKey(tenantId, approvalId))?.record ?? null;
    },
    async remove(tenantId, approvalId) {
      rows.delete(frameKey(tenantId, approvalId));
    },
  };
}
