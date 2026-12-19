import { z } from "zod";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const thresholds = z.strictObject({
  cpuMicros: count.optional(),
  storedBytes: count.optional(),
  notificationAttempts: count.optional(),
});
const cpuDelta = z.strictObject({ user: count, system: count });
type Resource = keyof z.infer<typeof thresholds>;

/**
 * One isolated local scenario per tenant, starting with empty storage.
 * Supply non-overlapping process.cpuUsage(start) deltas from an isolated worker.
 * Attempts count individual destinations including retries, regardless of delivery.
 * Synthetic comparisons only. No production admission, billing or persistence.
 */
export function createLocalResourceMeter(config: unknown = {}) {
  const limits = thresholds.parse(config);
  const usage = { cpuMicros: 0, storedBytes: 0, notificationAttempts: 0 };
  const sizes = new Map<string, number>();

  return {
    recordCpu(delta: unknown) {
      const { user, system } = cpuDelta.parse(delta);
      usage.cpuMicros = count.parse(usage.cpuMicros + user + system);
    },

    recordAttempt() {
      usage.notificationAttempts = count.parse(usage.notificationAttempts + 1);
    },

    put(key: string, payload: string | Buffer) {
      const bytes = Buffer.byteLength(payload);
      usage.storedBytes = count.parse(usage.storedBytes - (sizes.get(key) ?? 0) + bytes);
      sizes.set(key, bytes);
    },

    remove(key: string) {
      usage.storedBytes -= sizes.get(key) ?? 0;
      sizes.delete(key);
    },

    report() {
      const exceeded = (Object.keys(usage) as Resource[]).filter((resource) => {
        const limit = limits[resource];
        return limit !== undefined && usage[resource] > limit;
      });
      return { usage: { ...usage }, exceeded };
    },
  };
}
