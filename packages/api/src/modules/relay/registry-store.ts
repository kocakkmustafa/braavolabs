/**
 * Durable relay session registry (plan item 1.6).
 *
 * relay.core.ts keeps every tenant/owner decision as a pure, synchronous
 * function over the in-memory `RelayState` map. This module makes that map a
 * write-through CACHE of a Redis-backed registry, without changing a single
 * core signature: the router hydrates the records a request needs before it
 * calls the core, and persists the records the core (or bus.ts's sequence
 * reservation) mutated afterwards. A process restart or a second API instance
 * therefore sees the same sessions, owners, lifecycle and cursors.
 *
 * Keys are tenant-namespaced (same defense-in-depth as bus.ts's buffer keys):
 *   relay:registry:<tenantId>:session:<sessionId>  JSON SessionRecord
 *   relay:registry:<tenantId>:index                 SET of sessionIds
 * Every key carries a TTL — 24h sliding for active sessions (refreshed on each
 * write), 1h once ended — so the registry never leaves permanent keys.
 *
 * Failure mode: a Redis error is logged and the request continues on the
 * in-memory map, i.e. exactly the pre-1.6 single-process behaviour. A record
 * read back from Redis is schema-checked and must match the requested tenant.
 *
 * The bus advances each durable cursor in the same operation as publication.
 * Later snapshot saves merge both directions by max, including across writers.
 */
import { z } from "zod";
import type { RelayState, SessionRecord } from "./relay.core";
import { SURFACES } from "./protocol";

export const REGISTRY_ACTIVE_TTL_SECONDS = 86_400;
export const REGISTRY_ENDED_TTL_SECONDS = 3600;

export interface RegistryRedis {
  get(key: string): Promise<string | null>;
  eval(script: string, keys: number, ...args: (string | number)[]): Promise<unknown>;
  del(key: string): Promise<unknown>;
  srem(key: string, member: string): Promise<unknown>;
  smembers(key: string): Promise<string[]>;
}

type WriteMode = "create" | "update";

export interface RelayRegistryStore {
  load(tenantId: string, sessionId: string): Promise<SessionRecord | undefined>;
  loadTenant(tenantId: string): Promise<SessionRecord[]>;
  save(record: SessionRecord, mode: WriteMode): Promise<SessionRecord | undefined>;
  remove(tenantId: string, sessionId: string): Promise<void>;
}

export const sessionKey = (tenantId: string, sessionId: string) => `relay:registry:${tenantId}:session:${sessionId}`;
const indexKey = (tenantId: string) => `relay:registry:${tenantId}:index`;

const cursor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const SessionRecordSchema = z.object({
  sessionId: z.string().min(1).max(200),
  tenantId: z.string().min(1),
  userId: z.string().min(1),
  surface: z.enum(SURFACES),
  label: z.string().optional(),
  cwd: z.string().optional(),
  status: z.enum(["active", "ended"]),
  createdAt: z.string(),
  sequence: z.object({ events: cursor, commands: cursor }),
  sealed: z.object({ hostKid: z.string().min(1).max(200) }).strict().optional(),
});

function parseRecord(raw: string | null, tenantId: string, sessionId: string): SessionRecord | undefined {
  if (!raw) return undefined;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  const parsed = SessionRecordSchema.safeParse(value);
  if (!parsed.success) return undefined;
  // A record stored under one tenant's key must describe that tenant and session.
  if (parsed.data.tenantId !== tenantId || parsed.data.sessionId !== sessionId) return undefined;
  return parsed.data as SessionRecord;
}

// Run the entire merge in Redis: no read/write gap or retry budget that
// can lose the terminal write under load. Redis cjson only encodes 14
// significant digits, so format the two safe integer cursors separately.
export const REGISTRY_CURSOR_LUA = `
local function cursor(n)
  assert(type(n) == "number" and n >= 0 and n <= 9007199254740991 and n == math.floor(n), "invalid cursor")
  return n
end
local function encodeRecord(record)
  local events, commands = cursor(record.sequence.events), cursor(record.sequence.commands)
  local sequence = record.sequence
  record.sequence = nil
  local encoded = string.sub(cjson.encode(record), 1, -2)
    .. string.format(',"sequence":{"events":%.0f,"commands":%.0f}}', events, commands)
  record.sequence = sequence
  return encoded
end
`;

const SAVE_SESSION = `
${REGISTRY_CURSOR_LUA}
local raw = redis.call("GET", KEYS[1])
local incoming = cjson.decode(ARGV[2])
local record = incoming
local keep = false
if ARGV[1] == "create" then
  assert(not raw, "relay session already exists")
else
  if not raw then return nil end
  record = cjson.decode(raw)
  assert(record.tenantId == incoming.tenantId and record.sessionId == incoming.sessionId
    and record.userId == incoming.userId, "relay session identity mismatch")
  assert(record.status == "active" or record.status == "ended", "invalid session status")
  keep = record.status == "ended"
  if incoming.status == "ended" then record.status = "ended" end
end
for _, direction in ipairs({"events", "commands"}) do
  record.sequence[direction] = math.max(cursor(record.sequence[direction]), cursor(incoming.sequence[direction]))
end
local value = encodeRecord(record)
if keep then
  redis.call("SET", KEYS[1], value, "KEEPTTL")
else
  redis.call("SET", KEYS[1], value, "EX", record.status == "ended" and ARGV[4] or ARGV[3])
end
redis.call("SADD", KEYS[2], record.sessionId)
redis.call("EXPIRE", KEYS[2], ARGV[3])
return value
`;

export function createRedisRegistryStore(client: RegistryRedis): RelayRegistryStore {
  return {
    async load(tenantId, sessionId) {
      return parseRecord(await client.get(sessionKey(tenantId, sessionId)), tenantId, sessionId);
    },
    async loadTenant(tenantId) {
      const ids = await client.smembers(indexKey(tenantId));
      const records: SessionRecord[] = [];
      for (const id of ids) {
        const record = parseRecord(await client.get(sessionKey(tenantId, id)), tenantId, id);
        if (record) records.push(record);
        else await client.srem(indexKey(tenantId), id); // expired or invalid: drop the dangling index entry
      }
      return records;
    },
    async save(record, mode) {
      const { tenantId, sessionId } = record;
      const result = await client.eval(SAVE_SESSION, 2, sessionKey(tenantId, sessionId), indexKey(tenantId),
        mode, JSON.stringify(record), REGISTRY_ACTIVE_TTL_SECONDS, REGISTRY_ENDED_TTL_SECONDS);
      if (result === null && mode === "update") return undefined; // expired or evicted
      const saved = typeof result === "string" && parseRecord(result, tenantId, sessionId);
      if (!saved) throw new Error("Invalid relay registry write result");
      return saved;
    },
    async remove(tenantId, sessionId) {
      await client.del(sessionKey(tenantId, sessionId));
      await client.srem(indexKey(tenantId), sessionId);
    },
  };
}

type Warn = (context: Record<string, unknown>, message: string) => void;

// A successful miss invalidates a previously stored object, but a session
// registered during an outage must still work in its original API process.
const persisted = new WeakSet<SessionRecord>();
export const isPersisted = (record: SessionRecord) => persisted.has(record);

function adopt(state: RelayState, stored: SessionRecord): void {
  const cached = state.sessions.get(stored.sessionId);
  if (!cached) {
    persisted.add(stored);
    state.sessions.set(stored.sessionId, stored);
    return;
  }
  if (cached.tenantId !== stored.tenantId || cached.userId !== stored.userId) return; // never let storage rebind ownership
  persisted.add(cached);
  // Cursors only move forward; an ended session never comes back to life. A cached
  // cursor that is already invalid stays invalid so bus.ts keeps failing closed.
  for (const direction of ["events", "commands"] as const) {
    const current = cached.sequence[direction];
    if (Number.isSafeInteger(current) && current >= 0) cached.sequence[direction] = Math.max(current, stored.sequence[direction]);
  }
  if (stored.status === "ended") cached.status = "ended";
  // ONY-15: sealed mode is set at registration and only ever kept (no downgrade).
  if (stored.sealed && !cached.sealed) cached.sealed = stored.sealed;
}

/** Make sure the one record a request is about is in the cache (no-op on Redis failure). */
export async function hydrateSession(state: RelayState, store: RelayRegistryStore, tenantId: string, sessionId: string, warn: Warn): Promise<void> {
  try {
    const cached = state.sessions.get(sessionId);
    const known = cached?.tenantId === tenantId && persisted.has(cached);
    const stored = await store.load(tenantId, sessionId);
    if (stored) adopt(state, stored);
    else if (known && state.sessions.get(sessionId) === cached) state.sessions.delete(sessionId);
  } catch (err) {
    warn({ tenantId, sessionId, err }, "relay registry load failed; using in-memory registry");
  }
}

/** Load every stored session of a tenant into the cache (cap accounting and listing). */
export async function hydrateTenant(state: RelayState, store: RelayRegistryStore, tenantId: string, warn: Warn): Promise<void> {
  try {
    const known = new Set([...state.sessions.values()].filter(s => s.tenantId === tenantId && persisted.has(s)));
    for (const stored of await store.loadTenant(tenantId)) {
      const cached = state.sessions.get(stored.sessionId);
      if (cached) known.delete(cached);
      adopt(state, stored);
    }
    for (const stale of known) {
      if (state.sessions.get(stale.sessionId) === stale) state.sessions.delete(stale.sessionId);
    }
  } catch (err) {
    warn({ tenantId, err }, "relay registry tenant load failed; using in-memory registry");
  }
}

/**
 * Persist a record the request mutated — only while the cache still holds that
 * exact record, so an in-flight publish finishing after eviction cannot
 * resurrect the evicted session in storage.
 */
export async function persistSession(state: RelayState, store: RelayRegistryStore, record: SessionRecord, warn: Warn, mode: WriteMode = "update"): Promise<void> {
  if (state.sessions.get(record.sessionId) !== record) return;
  try {
    const saved = await store.save(record, mode);
    if (state.sessions.get(record.sessionId) !== record) return;
    if (saved) adopt(state, saved);
    else if (persisted.has(record)) state.sessions.delete(record.sessionId);
  } catch (err) {
    warn({ tenantId: record.tenantId, sessionId: record.sessionId, err }, "relay registry save failed");
  }
}

export async function forgetSessions(store: RelayRegistryStore, tenantId: string, sessionIds: Iterable<string>, warn: Warn): Promise<void> {
  for (const sessionId of sessionIds) {
    try { await store.remove(tenantId, sessionId); } catch (err) {
      warn({ tenantId, sessionId, err }, "relay registry remove failed");
    }
  }
}
