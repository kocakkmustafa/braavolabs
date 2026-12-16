import type { SessionRecord } from "../relay.core";

// Model the registry Lua script for the in-memory store and HTTP tests.
// registry-concurrency.redis.test.ts runs the actual script on Redis.
export function mergeRegistryWrite(previous: string | undefined, mode: string, raw: string) {
  const record: SessionRecord = JSON.parse(raw);
  if (mode === "create" && previous) throw new Error("Duplicate session");
  if (mode === "update" && !previous) return null;
  const stored: SessionRecord = previous ? JSON.parse(previous) : record;
  if (stored.userId !== record.userId || stored.tenantId !== record.tenantId || stored.sessionId !== record.sessionId) {
    throw new Error("Identity mismatch");
  }
  const keep = !!previous && stored.status === "ended";
  if (record.status === "ended") stored.status = "ended";
  stored.sequence.events = Math.max(stored.sequence.events, record.sequence.events);
  stored.sequence.commands = Math.max(stored.sequence.commands, record.sequence.commands);
  return { id: stored.sessionId, keep, ended: stored.status === "ended", value: JSON.stringify(stored) };
}
