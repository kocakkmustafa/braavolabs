/**
 * Relay session bus — Redis pub/sub + capped replay buffer for both directions of the
 * relay control plane:
 *
 *   events:   LOCAL session  → companion   (relay:sess:events:{tenantId}:{id})
 *   commands: companion      → LOCAL session (relay:sess:cmds:{tenantId}:{id})
 *
 * Each direction gets its own per-session monotonic `seq` (held by the session registry,
 * doubling as the SSE event-id / Last-Event-ID resume cursor) and its own
 * capped, TTL'd replay buffer — same BUFFER_MAX/TTL constants as runs.
 * Both publish functions redact the payload's free-text fields (see
 * protocol.ts) before it ever touches Redis.
 *
 * TENANT-NAMESPACED KEYS (adversarial review P1, layer 2 of 2): every Redis
 * key here is keyed by `{tenantId}:{sessionId}`, not sessionId alone. The
 * in-memory session registry (relay.core.ts) resets on a process restart,
 * but these Redis buffers survive it (TTL 3600s). Layer 1 of the P1 fix
 * (crypto-random session ids, router.ts) makes a sessionId collision across
 * process generations astronomically unlikely — but layer 1 alone still
 * left a single-sessionId-keyed buffer that WOULD leak a prior tenant's
 * events to whichever tenant next happens to hold that id, if it ever did
 * collide. Namespacing by tenantId closes that even if layer 1 somehow
 * fails: a buffer written under `tenant-a`'s key is simply a different
 * Redis key than the one `tenant-b`'s same-named session reads from, full
 * stop — no reliance on id uniqueness for the isolation guarantee.
 */
import { createHash, randomUUID } from "node:crypto";
import { isDaemonChat, type SessionRecord } from "./relay.core";
import { isPersisted, REGISTRY_CURSOR_LUA, REGISTRY_ENDED_TTL_SECONDS, sessionKey } from "./registry-store";
import { redis } from "../../lib/redis";
import { logger } from "../../lib/logger";
import {
  COMMAND_RECEIPT,
  relayCommandReceiptsEnabled,
  redactSessionEventInput,
  redactControlCommand,
  type SessionEvent,
  type SessionEventInput,
  type ControlCommand,
  type ControlCommandMessage,
} from "./protocol";
import type { SealedDirection, SealedInput } from "./sealed";

const BUFFER_MAX = 250;
const TTL_SECONDS = 3600;

const ns = (tenantId: string, sessionId: string) => `${tenantId}:${sessionId}`;

const EVENTS_CHANNEL = (tenantId: string, sessionId: string) => `relay:sess:events:${ns(tenantId, sessionId)}`;
const EVENTS_BUFFER_KEY = (tenantId: string, sessionId: string) => `relay:sess:events:buf:${ns(tenantId, sessionId)}`;

const CMDS_CHANNEL = (tenantId: string, sessionId: string) => `relay:sess:cmds:${ns(tenantId, sessionId)}`;
const CMDS_BUFFER_KEY = (tenantId: string, sessionId: string) => `relay:sess:cmds:buf:${ns(tenantId, sessionId)}`;
/** The highest command sequence that was handed to the computer. Begins with the queue, one below its first command. */
const CMDS_TAKEN_KEY = (tenantId: string, sessionId: string) => `relay:sess:cmds:taken:${ns(tenantId, sessionId)}`;

export const relayEventChannel = EVENTS_CHANNEL;
export const relayCommandChannel = CMDS_CHANNEL;

// A small host-end marker and notification on the same tenant-scoped name.
// Command listeners never have to load or subscribe to the host's output history.
export const relayHostEnd = (tenantId: string, sessionId: string) => `relay:sess:ended:${ns(tenantId, sessionId)}`;

export async function hasHostEnded(tenantId: string, sessionId: string): Promise<boolean> {
  try {
    return await redis.get(relayHostEnd(tenantId, sessionId)) === "ended";
  } catch (err) {
    logger.warn({ tenantId, sessionId, err }, "Relay end marker unavailable, using session registry");
    return false;
  }
}

// Reserve locally before yielding, including during a registry outage. Redis
// may return a higher value if a different process published first. Never
// roll back a reservation on failure or an out-of-order response.
function nextSequence(session: SessionRecord, direction: "events" | "commands"): number {
  const previous = session.sequence[direction];
  if (!Number.isSafeInteger(previous) || previous < 0 || previous >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Invalid or exhausted relay sequence");
  }
  return ++session.sequence[direction];
}

/**
 * Redact, assign envelope (sessionId + monotonic seq + ts), buffer, and
 * publish a session event. Never throws — losing a mirrored observability
 * event is lower severity than losing a control command (see
 * publishControlCommand below, which DOES report delivery status).
 */
export async function publishSessionEvent(session: SessionRecord, input: SessionEventInput): Promise<void> {
  const { sessionId, tenantId } = session;
  try {
    await publishFrame(session, "events", redactSessionEventInput(input), input.type === "status" && input.state === "ended");
  } catch (err) {
    logger.warn(
      { sessionId, tenantId, type: input.type, err },
      "publishSessionEvent failed (non-fatal)",
    );
  }
}

/** Replay buffered session events with seq greater than `afterSeq` (0 = all). Never throws. */
export async function getBufferedSessionEvents(sessionId: string, tenantId: string, afterSeq = 0): Promise<SessionEvent[]> {
  try {
    const raw = await redis.lrange(EVENTS_BUFFER_KEY(tenantId, sessionId), 0, -1);
    const evs = raw.map((r) => JSON.parse(r) as SessionEvent);
    return afterSeq > 0 ? evs.filter((e) => e.seq > afterSeq) : evs;
  } catch (err) {
    logger.warn({ sessionId, tenantId, err }, "getBufferedSessionEvents failed (non-fatal)");
    return [];
  }
}

// Reserve and publish in the same operation: separate INCR and PUBLISH
// calls could arrive out of order and make an SSE client skip a frame.
// Only splice in the ID. Re-encoding the payload in Lua would turn [] into
// {} and lose precision on large token counts.
const BUFFER_AND_PUBLISH = `
  ${REGISTRY_CURSOR_LUA}
  local buf, registry = KEYS[1], KEYS[2]
  local direction, seq = ARGV[4], cursor(tonumber(ARGV[5]))
  -- A client that lost its connection sends an unanswered script again. The
  -- same instruction must not enter the queue twice: repeat the first answer.
  local once = direction == "commands" and ARGV[12]
  local before = once and redis.call("GET", once)
  if before then return tonumber(before) end
  local max = tonumber(ARGV[3])
  local taken = direction == "commands" and ARGV[13]
  -- The oldest command makes room only when the computer had it already. One that still waits is never dropped without a word: the
  -- new one is refused instead. A Stop is always taken, on top of the full queue. Without a mark (a queue from before it): as before.
  if taken and redis.call("LLEN", buf) >= max then
    local mark = redis.call("ZSCORE", taken, "seq")
    if mark and cjson.decode(redis.call("LINDEX", buf, 0)).seq > tonumber(mark) then
      if ARGV[14] ~= "stop" then return "full" end
      max = max * 2
    end
  end
  local raw = redis.call("GET", registry)
  local terminal
  if raw then
    local record = cjson.decode(raw)
    assert(record.tenantId == ARGV[6] and record.sessionId == ARGV[7] and record.userId == ARGV[8],
      "relay session identity mismatch")
    if direction == "commands" and record.status ~= "active" then return 0 end
    seq = cursor(math.max(seq, cursor(record.sequence[direction]) + 1))
    record.sequence[direction] = seq
    redis.call("SET", registry, encodeRecord(record), "KEEPTTL")
    if ARGV[10] ~= "0" and record.status == "active" then
      record.status = "ended"
      terminal = encodeRecord(record)
    end
  elseif ARGV[9] == "durable" then
    return 0
  end
  local payload = string.sub(ARGV[1], 1, -2) .. string.format(',"seq":%.0f}', seq)
  local size = redis.call("RPUSH", buf, payload)
  local displaced
  local buffered = pcall(function()
    redis.call("EXPIRE", buf, ARGV[2])
    if once then redis.call("SET", once, string.format("%.0f", seq), "EX", ARGV[2]) end
    if taken then
      if size == 1 then redis.call("ZADD", taken, "NX", seq - 1, "seq") end
      redis.call("EXPIRE", taken, ARGV[2])
    end
    if size > max then displaced = redis.call("LPOP", buf) end
  end)
  local ok = buffered and pcall(redis.call, "PUBLISH", ARGV[11], payload)
  -- Rejected commands must never be replayed. Events are best effort:
  -- preserve their history and host-end marker even if live delivery fails.
  if not buffered or (not ok and direction == "commands") then
    redis.call("RPOP", buf)
    if once then redis.call("DEL", once) end
    if displaced then redis.call("LPUSH", buf, displaced) end
    return 0
  end
  -- No other writer can enter between PUBLISH and this lifecycle change.
  -- An explicit command rejection returned above, leaving the session active.
  if terminal then
    local saved = redis.pcall("SET", registry, terminal, "EX", ARGV[10])
    if saved.err and direction == "commands" then return -seq end
  end
  if KEYS[3] then
    redis.call("SET", KEYS[3], "ended", "EX", ARGV[2])
    redis.call("PUBLISH", KEYS[3], "ended")
  end
  return ok and seq or 0
`;

/** Not sent: as many commands as the queue holds still wait for the computer. */
class QueueFull extends Error {}

async function publishFrame(session: SessionRecord, direction: "commands" | "events",
  redacted: ControlCommand | SessionEventInput | SealedInput, hostEnd = false, once?: string): Promise<void> {
  const { tenantId, sessionId, userId } = session;
  const proposed = nextSequence(session, direction);
  const payload = JSON.stringify({ ...redacted, sessionId, ts: new Date().toISOString() });
  const buffer = direction === "commands" ? CMDS_BUFFER_KEY : EVENTS_BUFFER_KEY;
  const channel = direction === "commands" ? CMDS_CHANNEL : EVENTS_CHANNEL;
  const keys = [buffer(tenantId, sessionId), sessionKey(tenantId, sessionId)];
  if (hostEnd) keys.push(relayHostEnd(tenantId, sessionId));
  const terminal = hostEnd || (direction === "commands" && redacted.type === "kill" && !isDaemonChat(session));
  const result = await redis.eval(BUFFER_AND_PUBLISH, keys.length, ...keys,
    payload, TTL_SECONDS, BUFFER_MAX, direction, proposed, tenantId, sessionId, userId,
    isPersisted(session) ? "durable" : "local", terminal ? REGISTRY_ENDED_TTL_SECONDS : 0, channel(tenantId, sessionId),
    `relay:sess:cmds:once:${once ?? randomUUID()}`, CMDS_TAKEN_KEY(tenantId, sessionId), redacted.type === "kill" ? "stop" : "");
  if (result === "full") throw new QueueFull();
  if (typeof result !== "number" || !Number.isSafeInteger(result) || Math.abs(result) < (once ? 1 : proposed)) {
    throw new Error("Relay publish transaction failed");
  }
  // A confirmed command must never be retried just because the terminal
  // write failed. The router also persists the ended record after publish.
  if (result < 0) logger.warn({ tenantId, sessionId }, "Relay terminal write failed after delivery");
  session.sequence[direction] = Math.max(session.sequence[direction], Math.abs(result));
}

/**
 * Redact, assign envelope, buffer, and publish a control command aimed at
 * the LOCAL session. Returns whether Redis confirmed the publish
 * (adversarial review P2-3): unlike publishSessionEvent, a control command
 * changes agent behavior — a silently-lost `kill` leaves the companion
 * believing the session ended while the local agent keeps running, and a
 * silently-lost `approve`/`reject` leaves a governed action stuck forever.
 * Still never THROWS (a Redis blip must not crash the request handler) —
 * failure is reported via the boolean return, and the router turns a
 * `false` into an honest 503 instead of a false-positive 202. `"full"`: not
 * sent either, because the queue is full of commands the computer never had.
 */
export async function publishControlCommand(session: SessionRecord, cmd: ControlCommand): Promise<boolean | "full"> {
  const { sessionId, tenantId } = session;
  try {
    // The same instruction again after its claim lapsed (an API died before settling it) is still one entry.
    // A Stop is always published again.
    const once = cmd.type === "steer" && cmd.commandId
      ? `${ns(tenantId, sessionId)}:${cmd.commandId}:${commandHash(cmd)}` : undefined;
    const publish = () => publishFrame(session, "commands", redactControlCommand(cmd), false, once);
    // Instructions that waited too long go first, each with its answer to the phone.
    await publish().catch(async (err) => {
      if (!(err instanceof QueueFull) || !await reportWaitingExpired(session, true)) throw err;
      await publish();
    });
    return true;
  } catch (err) {
    if (err instanceof QueueFull) return "full";
    logger.warn(
      { sessionId, tenantId, type: cmd.type, err },
      "Relay command delivery could not be confirmed",
    );
    return false;
  }
}

// ─── Relay commands v2: one server receipt per commandId ───────────────
// The claim holds a hash of the command, never its text: "pending:<hash>" while
// publishing, then "done:<hash>" for as long as the command buffer lives. A
// pending claim is short: an API that died while publishing never settles it.
const PENDING_CLAIM_SECONDS = 30;
const CLAIM_KEY = (tenantId: string, sessionId: string, commandId: string) =>
  `relay:sess:cmds:id:${ns(tenantId, sessionId)}:${commandId}`;

const commandHash = (cmd: ControlCommand) => createHash("sha256").update(JSON.stringify(
  cmd.type === "steer" ? [cmd.type, cmd.message, cmd.turnId ?? null] : [cmd.type],
)).digest("hex");

export type CommandClaim = "new" | "duplicate" | "conflict" | "unconfirmed";

async function readClaim(key: string, hash: string): Promise<CommandClaim> {
  const stored = await redis.get(key);
  if (stored === `done:${hash}`) return "duplicate";
  return stored && !stored.endsWith(`:${hash}`) ? "conflict" : "unconfirmed";
}

/** Claim a commandId before publishing. A Redis failure is "unconfirmed": only a Stop may still be published. */
export async function claimCommand(session: SessionRecord, commandId: string, cmd: ControlCommand): Promise<CommandClaim> {
  const { tenantId, sessionId } = session;
  const key = CLAIM_KEY(tenantId, sessionId, commandId);
  const hash = commandHash(cmd);
  try {
    if (await redis.set(key, `pending:${hash}`, "EX", PENDING_CLAIM_SECONDS, "NX")) return "new";
    return await readClaim(key, hash);
  } catch (err) {
    logger.warn({ sessionId, tenantId, err }, "Relay command claim failed");
    return "unconfirmed";
  }
}

/** What an earlier request made of this commandId, without claiming it (for a session that has since ended). */
export async function findCommandClaim(session: SessionRecord, commandId: string, cmd: ControlCommand): Promise<CommandClaim> {
  try {
    return await readClaim(CLAIM_KEY(session.tenantId, session.sessionId, commandId), commandHash(cmd));
  } catch (err) {
    logger.warn({ sessionId: session.sessionId, tenantId: session.tenantId, err }, "Relay command claim lookup failed");
    return "unconfirmed";
  }
}

/** Confirm a published command, or release the claim so that a retry works. Never throws. */
export async function settleCommandClaim(session: SessionRecord, commandId: string, cmd: ControlCommand, delivered: boolean): Promise<void> {
  const { tenantId, sessionId } = session;
  const key = CLAIM_KEY(tenantId, sessionId, commandId);
  try {
    if (delivered) await redis.set(key, `done:${commandHash(cmd)}`, "EX", TTL_SECONDS);
    else await redis.del(key);
  } catch (err) {
    logger.warn({ sessionId, tenantId, err }, "Relay command claim could not be settled");
  }
}

/**
 * ONY-15: buffer and publish an end-to-end sealed frame exactly as the client
 * sent it. No redaction, decoding or parsing of the ciphertext: the relay
 * cannot read it and must not alter it. A sealed frame is never terminal
 * (a Stop stays a cleartext `kill`). Reports delivery like
 * publishControlCommand; never throws.
 */
export async function publishSealedFrame(session: SessionRecord, direction: SealedDirection, frame: SealedInput): Promise<boolean | "full"> {
  const { sessionId, tenantId } = session;
  try {
    await publishFrame(session, direction, frame);
    return true;
  } catch (err) {
    if (err instanceof QueueFull) return "full";
    logger.warn({ sessionId, tenantId, direction, type: frame.type, err }, "Relay sealed frame delivery could not be confirmed");
    return false;
  }
}

/** How long an instruction may wait for the computer (receipts switch ON). A Stop never expires. */
export const INSTRUCTION_MAX_AGE_MS = 10 * 60_000;

export function instructionExpired(cmd: ControlCommandMessage, now = Date.now()): boolean {
  return cmd.type === "steer" && !!cmd.commandId && now - Date.parse(cmd.ts) > INSTRUCTION_MAX_AGE_MS;
}

const ANSWERED_KEY = (tenantId: string, sessionId: string, commandId: string) =>
  `relay:sess:cmds:answered:${ns(tenantId, sessionId)}:${commandId}`;

/** The computer answered this command itself: the relay never says anything else about it. Never throws. */
export async function noteCommandAnswered(session: SessionRecord, commandId: string): Promise<void> {
  const { tenantId, sessionId } = session;
  try {
    await redis.set(ANSWERED_KEY(tenantId, sessionId, commandId), "1", "EX", TTL_SECONDS);
  } catch (err) {
    logger.warn({ sessionId, tenantId, err }, "Relay command answer could not be noted");
  }
}

/** Tell the companion, once, that an instruction expired before the computer could take it. Never throws. */
export async function reportExpiredCommand(session: SessionRecord, commandId: string): Promise<boolean> {
  const { tenantId, sessionId } = session;
  const key = ANSWERED_KEY(tenantId, sessionId, commandId), mine = randomUUID();
  try {
    // Sent again after a lost connection, NX finds its own first write: that is still this call's answer.
    if (!await redis.set(key, mine, "EX", TTL_SECONDS, "NX") && await redis.get(key) !== mine) return true;
  } catch (err) {
    logger.warn({ sessionId, tenantId, err }, "Relay command expiry could not be reported");
    return false;
  }
  await publishSessionEvent(session, { type: COMMAND_RECEIPT, commandId, outcome: "refused_expired" });
  return true;
}

/**
 * The computer was handed everything up to `seq`. Only ever raised, so an older stream of the same session takes nothing back.
 * False when it could not be kept: the stream tries again. Never throws.
 */
export async function noteCommandsTaken(session: SessionRecord, seq: number): Promise<boolean> {
  const { tenantId, sessionId } = session, key = CMDS_TAKEN_KEY(tenantId, sessionId);
  try {
    await redis.zadd(key, "GT", seq, "seq");
    await redis.expire(key, TTL_SECONDS);
    return true;
  } catch (err) {
    logger.warn({ sessionId, tenantId, err }, "Relay command hand-over could not be noted");
    return false;
  }
}

/** Longer than a stream needs to note (again) what it handed over in the last moment before an instruction expired. */
const HANDOVER_GRACE_MS = 60_000;
const LOOK_SECONDS = 10;

/**
 * Receipts switch ON: tells the phone about instructions that expired while no computer took them, and takes them out of the queue.
 * Asked by the phone's own poll and stream, one look per session in ten seconds, or `now` when a full queue needs the room.
 * Returns how many left. Never throws.
 */
export async function reportWaitingExpired(session: SessionRecord, now = false): Promise<number> {
  const { tenantId, sessionId } = session;
  if (!relayCommandReceiptsEnabled() || session.status !== "active") return 0;
  let left = 0;
  try {
    if (!now && !await redis.set(`relay:sess:cmds:look:${ns(tenantId, sessionId)}`, "1", "EX", LOOK_SECONDS, "NX")) return 0;
    const mark = await redis.zscore(CMDS_TAKEN_KEY(tenantId, sessionId), "seq");
    if (mark === null) return 0;
    const buffer = CMDS_BUFFER_KEY(tenantId, sessionId);
    for (const raw of await redis.lrange(buffer, 0, -1)) {
      const cmd = JSON.parse(raw) as ControlCommandMessage;
      if (cmd.seq <= Number(mark) || !instructionExpired(cmd, Date.now() - HANDOVER_GRACE_MS)) continue;
      if (!await reportExpiredCommand(session, (cmd as { commandId: string }).commandId)) continue;
      left += await redis.lrem(buffer, 1, raw);
    }
  } catch (err) {
    logger.warn({ sessionId, tenantId, err }, "Waiting relay commands could not be looked at");
  }
  return left;
}

/** Read the queue: commands with seq greater than `afterSeq` (0 = all), in order. THROWS when it cannot be read. */
export async function readControlCommands(sessionId: string, tenantId: string, afterSeq = 0): Promise<ControlCommandMessage[]> {
  const raw = await redis.lrange(CMDS_BUFFER_KEY(tenantId, sessionId), 0, -1);
  const cmds = raw.map((r) => JSON.parse(r) as ControlCommandMessage);
  return afterSeq > 0 ? cmds.filter((c) => c.seq > afterSeq) : cmds;
}

/** The same without the error: a queue that cannot be read looks empty. Never throws. */
export async function getBufferedControlCommands(sessionId: string, tenantId: string, afterSeq = 0): Promise<ControlCommandMessage[]> {
  try {
    return await readControlCommands(sessionId, tenantId, afterSeq);
  } catch (err) {
    logger.warn({ sessionId, tenantId, err }, "getBufferedControlCommands failed (non-fatal)");
    return [];
  }
}
