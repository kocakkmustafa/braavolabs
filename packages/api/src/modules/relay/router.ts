import { capturePairingHandle } from "../device-pairing/handle";
import { pairedApproval } from "../approval/paired-approval";
/**
 * Relay control-plane transport — mounted at /api/v1/relay (index.ts).
 *
 * Cloud side of the "Claude Code mobile panel" model: a LOCAL session
 * (desktop app or CLI, Lane-A/B / R6 computer-use running on the user's own
 * machine) registers itself, then mirrors its activity up as SessionEvents
 * and drains ControlCommands a companion (mobile) sends down. This process
 * never runs anything itself — it is a tenant- and OWNER-scoped mirror +
 * mailbox (owner-binding rationale: see relay.core.ts header).
 *
 * Every handler enforces tenant+owner scope through relay.core's pure
 * functions (canAccessSession / authorizeCommand) — see that file for the
 * actual isolation logic. A session that doesn't exist, one that exists but
 * belongs to another tenant, and one that exists in the SAME tenant but was
 * registered by a different user all collapse to the same 404 here, so a
 * probing caller can't learn which case they hit (cross-tenant/cross-user
 * leak = P1/P2 per the adversarial review).
 *
 * The session REGISTRY (`relayState`) is a write-through cache of a
 * tenant-namespaced, TTL'd Redis registry (registry-store.ts, plan 1.6):
 * each handler hydrates the records it needs before calling relay.core and
 * persists what changed afterwards, so sessions, owners, lifecycle and
 * cursors survive a restart and are visible to every instance. A Redis error
 * degrades to the in-memory map (the earlier single-process behaviour). The
 * event/command CHANNELS already run over Redis pub/sub.
 */
import { createHash, randomUUID } from "node:crypto";
import { Router } from "express";
import { authMiddleware, type AuthPayload } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { getCookieAccessToken } from "../../lib/authCookies";
import { logger } from "../../lib/logger";
import { isAccountClosed } from "../../lib/account-closure";
import { sessionEnded } from "../../lib/session-version";
import { runWithTenant } from "../../lib/tenant-context";
import { redis } from "../../lib/redis";
import {
  COMMAND_RECEIPT,
  SessionRegistrationSchema,
  SessionEventInputSchema,
  deliverableTo,
  parseIncludedEventTypes,
  ControlCommandSchema,
  ControlCommandV2Schema,
  SessionEventInputV2Schema,
  relayCommandReceiptsEnabled,
  type ControlCommand,
  type SessionEvent,
  type ControlCommandMessage,
} from "./protocol";
import {
  isSealedBody, MAX_SEALED_COMMAND_CT_LEN, relaySealedEnvelopeEnabled, SealedInputSchema, SEALED_KEY, sealedOptIn,
  SealedRegistrationSchema, sealedKid, SEALED_APPROVAL_PLACEHOLDER,
} from "./sealed";
import { sharedChat, sharedChatsEnabled } from "./shared-chat";
import { admitSealedFrame, liveHostKey, mayReadSealed, phonePeers, type SealedRefusal } from "./sealed-session";
import {
  createRelayState,
  registerSession,
  isDaemonChat,
  canAccessSession,
  authorizeCommand,
  endSession,
  getSession,
  listSessions,
  type RelayState,
  type SessionRecord,
  type SessionIdGenerator,
} from "./relay.core";
import {
  publishSessionEvent,
  getBufferedSessionEvents,
  relayEventChannel,
  publishControlCommand,
  readControlCommands,
  instructionExpired,
  noteCommandAnswered,
  reportExpiredCommand,
  reportWaitingExpired,
  noteCommandsTaken,
  publishSealedFrame,
  relayCommandChannel,
  relayHostEnd,
  hasHostEnded,
  claimCommand,
  findCommandClaim,
  settleCommandClaim,
  type CommandClaim,
} from "./bus";
import {
  createRedisRegistryStore,
  forgetSessions,
  hydrateSession,
  hydrateTenant,
  persistSession,
  type RegistryRedis,
} from "./registry-store";

/** A stream is authorised once, at its start: an account closed or signed out since then ends it at the next heartbeat. */
const accountEnded = async (auth: AuthPayload) =>
  await sessionEnded(auth) || await runWithTenant(auth.tenantId, () => isAccountClosed(auth.tenantId, auth.userId));

export const relayRouter = Router();
relayRouter.use(capturePairingHandle);
relayRouter.use(authMiddleware);

// Process-wide session registry for this first slice — exported so tests
// (and, later, an admin/diagnostics surface) can inspect it directly
// without reaching through HTTP.
export const relayState: RelayState = createRelayState();
const registry = createRedisRegistryStore(redis as unknown as RegistryRedis);
const warnRegistry = (context: Record<string, unknown>, message: string) => logger.warn(context, message);

// PRODUCTION session-id generator (adversarial review P1, layer 1 of 2):
// cryptographically random, so a session id can never collide across
// process restarts/generations even though `relayState` itself resets to
// empty on restart. relay.core.ts intentionally does NOT import `crypto`
// (kept pure/dependency-free) — this is the app-layer injection point. See
// relay.core.ts's mintSessionId doc for the full incident writeup and layer
// 2 (tenant-namespaced Redis buffer keys, bus.ts).
const cryptoMintId: SessionIdGenerator = () => `sess_${randomUUID()}`;

// P2-4 DoS guard (c): cap concurrent SSE connections per tenant — a
// registered-session cap alone doesn't stop one tenant from opening an
// unbounded number of long-lived stream connections against a handful of
// sessions. Simple in-memory counters are enough for this single-process
// slice.
const MAX_CONCURRENT_SSE_PER_TENANT = 20;
const liveSseByTenant = new Map<string, number>();

function tryAcquireSseSlot(tenantId: string): boolean {
  const current = liveSseByTenant.get(tenantId) ?? 0;
  if (current >= MAX_CONCURRENT_SSE_PER_TENANT) return false;
  liveSseByTenant.set(tenantId, current + 1);
  return true;
}

function releaseSseSlot(tenantId: string): void {
  const current = liveSseByTenant.get(tenantId) ?? 0;
  liveSseByTenant.set(tenantId, Math.max(0, current - 1));
}

// POST /relay/sessions — a LOCAL session (desktop/CLI) registers itself.
relayRouter.post("/sessions", async (req, res, next) => {
  try {
    // ONY-15: with the flag on, `sealed` names the host's enrolled executor key.
    // Flag off: the field is ignored as before (the plaintext schema drops it),
    // so a client asking for a sealed session must see `sealed: true` back.
    let hostKid: string | undefined;
    const { sealed: sealedReg, ...body } = (req.body ?? {}) as Record<string, unknown>;
    const reg = SessionRegistrationSchema.parse(relaySealedEnvelopeEnabled() ? body : req.body);
    if (relaySealedEnvelopeEnabled() && sealedReg !== undefined) {
      const host = SealedRegistrationSchema.parse(sealedReg);
      // A sealed session's label and cwd would be readable; they travel sealed instead.
      if (reg.label !== undefined || reg.cwd !== undefined) throw new AppError(400, "Sealed sessions carry no label or cwd");
      hostKid = sealedKid({ kind: "executor", credentialId: host.computerId, keyId: host.keyId });
      if (!await liveHostKey(req.auth!, hostKid)) throw new AppError(409, "refused");
    }
    const tenantId = req.auth!.tenantId;
    // Cap accounting must see the tenant's sessions from every instance/generation.
    await hydrateTenant(relayState, registry, tenantId, warnRegistry);
    const before = new Set([...relayState.sessions.values()].filter(s => s.tenantId === tenantId).map(s => s.sessionId));
    const result = registerSession(relayState, tenantId, req.auth!.userId, reg, { mintId: cryptoMintId });
    // Sealed before any await, so no request can see this session without it.
    if (result.ok && hostKid) result.record.sealed = { hostKid };
    // registerSession may evict the tenant's oldest ended sessions to make room.
    await forgetSessions(registry, tenantId, [...before].filter(id => !relayState.sessions.has(id)), warnRegistry);
    if (!result.ok) {
      // P2-4: per-tenant session cap exceeded even after evicting ended
      // sessions — genuinely too many ACTIVE sessions for this tenant.
      throw new AppError(429, "Too many active relay sessions for this workspace. End an existing session first.");
    }
    await persistSession(relayState, registry, result.record, warnRegistry, "create");
    res.status(201).json({
      ...(hostKid ? { sealed: true } : {}),
      sessionId: result.sessionId,
      surface: result.record.surface,
      label: result.record.label,
      status: result.record.status,
      createdAt: result.record.createdAt,
    });
  } catch (err) { next(err); }
});

// GET /relay/sessions — the CALLING USER's own active/known sessions, for
// the companion to pick one to observe/steer. Owner-scoped (relay.core.ts
// listSessions doc) — never another tenant's OR another user's rows, even
// within the same tenant.
relayRouter.get("/sessions", async (req, res, next) => {
  try {
    await hydrateTenant(relayState, registry, req.auth!.tenantId, warnRegistry);
    const sessions = listSessions(relayState, req.auth!.tenantId, req.auth!.userId);
    res.json({
      sessions: sessions.map((s) => ({
        sessionId: s.sessionId,
        surface: s.surface,
        label: s.label,
        cwd: s.cwd,
        status: s.status,
        createdAt: s.createdAt,
        ...(s.sealed ? { sealed: true } : {}),
      })),
    });
  } catch (err) { next(err); }
});

// ONY-15 sealed frames (RELAY_SEALED_ENVELOPE, default OFF). Shape-checked
// only, never decoded or redacted; the ciphertext is published unchanged. Same owner and
// lifecycle gate as the plaintext route: events need session access,
// commands need an active session and are authorized like a `steer` (a
// sealed frame can never be a Stop or an approval the server acts on).
// A companion announces its own agreement key with an empty key frame; only
// the host wraps content keys. Commands are bounded like a plaintext steer.
// A lost key frame is reported (503) so the host resends it. Flag OFF: the
// body falls through to the plaintext schemas and fails exactly as before.
//
// Rate limits, per login (one member cannot lock the whole workspace, and a
// removed phone whose access token still runs cannot use up what the computer needs): content
// events are frequent but cheap (cached host liveness); key frames, commands
// and the peer directory each read the pairing store.
//
// A login without an id (its session row could not be written, or an older one) is told apart by its access token, so
// that two of them do not share one bound (only two made in the same second hold the same token). All logins of a user together have a ceiling as well: a new login or a
// new token is no fresh start. It is asked second, so that what one login is refused does not count for the others.
const bySealedUser = (req: any): string => `${req.auth!.tenantId}:${req.auth!.userId}`;
const bySealedLogin = (req: any): string => `${bySealedUser(req)}:${req.auth!.pushSessionId ?? tokenMark(req)}`;
/** Of the signed part only: the signature has more than one spelling. A digest, because Redis must not hold a token. */
function tokenMark(req: any): string {
  const header: unknown = req.headers?.authorization;
  const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : getCookieAccessToken(req);
  return token ? `t-${createHash("sha256").update(token.slice(0, token.lastIndexOf("."))).digest("base64url").slice(0, 22)}` : "-";
}
export const SEALED_EVENTS_PER_MINUTE = 1_200;
export const SEALED_LOOKUPS_PER_MINUTE = 180;
/** The ceiling of a user is that of this many logins: the eight phones a session can have, and two computers. */
export const SEALED_LOGINS_PER_USER = 10;
const sealedLimits = (keyPrefix: string, perLogin: number) => [
  rateLimit({ keyPrefix, windowMs: 60_000, maxRequests: perLogin, identify: bySealedLogin }),
  rateLimit({ keyPrefix: `${keyPrefix}-user`, windowMs: 60_000, maxRequests: perLogin * SEALED_LOGINS_PER_USER, identify: bySealedUser }),
];
const sealedEventLimit = sealedLimits("rl:relay:sealed-events", SEALED_EVENTS_PER_MINUTE);
const sealedLookupLimit = sealedLimits("rl:relay:sealed-lookups", SEALED_LOOKUPS_PER_MINUTE);
/** Run limiters inside a handler, one after the other: false when one of them has already answered. */
async function within(limits: ReturnType<typeof rateLimit>[], req: any, res: any): Promise<boolean> {
  for (const limit of limits) {
    let passed = false;
    await limit(req, res, () => { passed = true; });
    if (!passed) return false;
  }
  return true;
}

async function postSealed(req: any, res: any, direction: "events" | "commands"): Promise<void> {
  const content = direction === "events" && req.body.type !== SEALED_KEY;
  if (!await within(content ? sealedEventLimit : sealedLookupLimit, req, res)) return;
  const frame = SealedInputSchema.parse(req.body);
  if (direction === "commands" && (frame.type === SEALED_KEY ? frame.wraps.length > 0 : frame.ct.length > MAX_SEALED_COMMAND_CT_LEN)) {
    throw new AppError(400, "Unsupported relay frame");
  }
  const sessionId = req.params.id as string;
  const { tenantId, userId } = req.auth!;
  await hydrateSession(relayState, registry, tenantId, sessionId, warnRegistry);
  const allowed = direction === "events"
    ? canAccessSession(relayState, tenantId, userId, sessionId)
    : authorizeCommand(relayState, tenantId, userId, sessionId, { type: "steer", message: "sealed" }).ok;
  if (!allowed) throw new AppError(404, "Session not found");
  const record = getSession(relayState, sessionId)!;
  // Increments 2 and 4: sealed frames only on a sealed session, each from a live,
  // correctly bound identity key, and content only while every phone that can
  // open it is live (sealed-session.ts). A code only where the sender must act on it.
  let refusal: SealedRefusal | null;
  try {
    refusal = await admitSealedFrame(req.auth!, record, direction, frame);
  } catch (err) {
    logger.warn({ sessionId, tenantId, direction, type: frame.type, err }, "Relay sealed frame could not be checked");
    throw new AppError(503, "Delivery could not be confirmed. Check the session before retrying.");
  }
  if (refusal) throw new AppError(409, "refused", undefined, refusal === "refused" ? undefined : refusal);
  const sent = await publishSealedFrame(record, direction, frame);
  if (sent === "full") throw queueFull();
  if (!sent && (direction === "commands" || frame.type === SEALED_KEY)) {
    throw new AppError(503, "Delivery could not be confirmed. Check the session before retrying.");
  }
  await persistSession(relayState, registry, record, warnRegistry);
  res.status(202).json({ success: true });
}

// ONY-15 no downgrade: on a sealed session (whatever the flag says now) only
// control frames stay readable: lifecycle status and the routing ids of an
// approval with the fixed placeholder text (or the content-free command-review
// text the protocol already fixes). Everything else must travel sealed.
const SEALED_PLAINTEXT_COMMANDS: readonly string[] = ["approve", "reject", "kill"];
function plaintextAllowedOnSealed(ev: { type: string; dialogText?: string; kind?: string }): boolean {
  if (ev.type === "status") return true;
  if (ev.type !== "approval-request") return false;
  return ev.dialogText === SEALED_APPROVAL_PLACEHOLDER || ev.kind === "command-review.v1";
}

// GET /relay/sessions/:id/sealed-peers — the identity keys of a sealed
// session: the host's executor key (the phone verifies the host's agreement
// binding with it) and the lasting keys of the owner's live phones (the host
// wraps the epoch key for no others and re-reads them at every epoch start and
// before it acts on a command). `you`: the key of the caller's own login, or
// null; a server without the lasting key does not answer the field at all.
// `now`: this server's time, the clock behind every command's `ts`, so that
// the host can tell how long a command waited whatever its own clock says.
// Public keys only. 404 while the flag is off and for anything not the
// caller's own sealed session; 409 once the host key is no longer live.
relayRouter.get("/sessions/:id/sealed-peers", async (req, res, next) => {
  try {
    if (!relaySealedEnvelopeEnabled()) throw new AppError(404, "Not found");
    if (!await within(sealedLookupLimit, req, res)) return;
    const sessionId = req.params.id as string;
    const { tenantId, userId } = req.auth!;
    await hydrateSession(relayState, registry, tenantId, sessionId, warnRegistry);
    const record = getSession(relayState, sessionId);
    if (!canAccessSession(relayState, tenantId, userId, sessionId) || !record?.sealed) {
      throw new AppError(404, "Session not found");
    }
    const hostKey = await liveHostKey({ tenantId, userId }, record.sealed.hostKid);
    if (!hostKey) throw new AppError(409, "refused");
    res.set("Cache-Control", "private, no-store");
    res.json({
      sessionId,
      host: { kid: record.sealed.hostKid, publicKey: hostKey },
      ...await phonePeers(req.auth!),
      now: new Date().toISOString(),
    });
  } catch (err) { next(err); }
});

// POST /relay/sessions/:id/events — the LOCAL session publishes a
// SessionEvent. zod parse (malformed → 400) → owner-check (cross-tenant OR
// cross-user-same-tenant/unknown → 404, no existence leak) → publish (bus
// redacts + buffers + fans out over Redis; never throws, so this always
// 202s once authorized). The owner-check doubles as the impersonation guard
// (P2-2): only the SAME user who registered the session may post events as
// it — a different tenant member can't inject fake approval-request/output
// events into someone else's mirror.
relayRouter.post("/sessions/:id/events", async (req, res, next) => {
  try {
    const sessionId = req.params.id as string;
    if (isSealedBody(req.body) && relaySealedEnvelopeEnabled()) return await postSealed(req, res, "events");
    const parsed = (relayCommandReceiptsEnabled() ? SessionEventInputV2Schema : SessionEventInputSchema).parse(req.body);

    await hydrateSession(relayState, registry, req.auth!.tenantId, sessionId, warnRegistry);
    if (!canAccessSession(relayState, req.auth!.tenantId, req.auth!.userId, sessionId)) {
      throw new AppError(404, "Session not found");
    }

    const record = getSession(relayState, sessionId)!;
    if (record.sealed && !plaintextAllowedOnSealed(parsed)) throw new AppError(409, "Sealed session: send this content sealed");
    if (parsed.type === COMMAND_RECEIPT) await noteCommandAnswered(record, parsed.commandId);
    await publishSessionEvent(record, parsed);

    // Keep the mirror response independent of grant existence and delivery.
    // Never turn a trimmed client alias into an exact action selector.
    if (parsed.type === "approval-request" && record.status === "active" && req.body.actionId === parsed.actionId) {
      await pairedApproval(req, { side: "owner", relaySessionId: sessionId, localActionId: parsed.actionId })
        .catch(() => null);
    }

    // The host's own graceful end is authoritative, including for daemon chat.
    if (parsed.type === "status" && parsed.state === "ended") {
      endSession(relayState, sessionId);
    }
    // The publish reserved a cursor (and maybe ended the session): persist both.
    await persistSession(relayState, registry, record, warnRegistry);

    res.status(202).json({ success: true });
  } catch (err) { next(err); }
});

/** A stream is authorised once, at its start. Sealed frames end after this long, the default life of an access token. */
export const SEALED_STREAM_MAX_MS = 3_600_000;

// GET /relay/sessions/:id/events (SSE) — companion subscribes to a
// session's event stream. Same Redis pub/sub + Last-Event-ID resume idiom
// as GET /runs/:id/stream (subscribe first, buffer live messages until the
// backlog replay is flushed, then drain — avoids both gaps and duplicates).
relayRouter.get("/sessions/:id/events", async (req, res) => {
  const sessionId = req.params.id as string;
  const tenantId = req.auth!.tenantId;
  await hydrateSession(relayState, registry, tenantId, sessionId, warnRegistry);
  if (!canAccessSession(relayState, tenantId, req.auth!.userId, sessionId)) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  if (!tryAcquireSseSlot(tenantId)) {
    res.status(429).json({ error: "Too many concurrent relay streams for this workspace." });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  if (typeof (res as any).flushHeaders === "function") (res as any).flushHeaders();

  const lastEventId = Number(req.headers["last-event-id"] ?? req.query.lastEventId ?? 0) || 0;
  let closed = false;
  let maxSeqWritten = lastEventId;
  const sub = redis.duplicate();

  function cleanup() {
    if (closed) return;
    closed = true;
    releaseSseSlot(tenantId);
    clearInterval(heartbeat);
    sub.removeAllListeners("message");
    sub.unsubscribe(relayEventChannel(tenantId, sessionId)).catch(() => {});
    sub.quit().catch(() => {});
    try { res.end(); } catch { /* already ended */ }
  }

  const included = parseIncludedEventTypes(req.query.include);
  const sealed = sealedOptIn(req.query.include);
  const writeNow = (ev: SessionEvent) => {
    if (closed || ev.seq <= maxSeqWritten) return;
    // Opt-in types (and ONY-15 sealed frames) never reach older companions.
    if (!(deliverableTo(ev, included) || (sealed && isSealedBody(ev)))) return;
    maxSeqWritten = ev.seq;
    res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
    if (ev.type === "status" && ev.state === "ended") {
      res.write("event: done\ndata: {}\n\n");
      cleanup();
    }
  };
  // ONY-15: a sealed frame goes out only after a look, made with the frame in
  // hand, that this login still has a live phone key. One at a time, so that
  // the frames keep their order. A check that fails ends the stream.
  const sealedUntil = Date.now() + SEALED_STREAM_MAX_MS;
  let withheld = false;
  let line: Promise<void> = Promise.resolve();
  const write = (ev: SessionEvent) => {
    if (!sealed) return writeNow(ev);
    line = line.then(async () => {
      if (closed) return;
      if (isSealedBody(ev) && ev.seq > maxSeqWritten) {
        const may = Date.now() < sealedUntil && await runWithTenant(tenantId, () => mayReadSealed(req.auth!));
        if (!may) {
          if (!withheld && !closed) res.write("event: sealed-refused\ndata: {}\n\n");
          withheld = true;
          return;
        }
        withheld = false;
      }
      writeNow(ev);
    }).catch((err) => {
      logger.warn({ sessionId, tenantId, err }, "relay sealed event could not be checked");
      cleanup();
    });
  };

  const pending: SessionEvent[] = [];
  let backlogFlushed = false;
  sub.on("message", (_ch: string, msg: string) => {
    try {
      const ev = JSON.parse(msg) as SessionEvent;
      if (backlogFlushed) write(ev);
      else pending.push(ev);
    } catch {
      /* ignore malformed */
    }
  });

  // nginx/CDNs idle-timeout silent connections; a comment line every 25s
  // keeps the socket alive (": " prefix = ignored per the EventSource spec).
  const heartbeat = setInterval(() => {
    if (closed) return;
    try { res.write(`: keepalive ${Date.now()}\n\n`); } catch { cleanup(); }
    const live = included.has(COMMAND_RECEIPT) && getSession(relayState, sessionId);
    if (live) void reportWaitingExpired(live);
    void accountEnded(req.auth!).then((ended) => { if (ended) cleanup(); }, cleanup);
  }, 25_000);

  req.on("close", cleanup);

  try {
    await sub.subscribe(relayEventChannel(tenantId, sessionId));
    for (const ev of await getBufferedSessionEvents(sessionId, tenantId, lastEventId)) write(ev);
    backlogFlushed = true;
    for (const ev of pending.splice(0)) write(ev);
    if (sealed) await line;

    // Already-ended session with nothing more coming → close after replay.
    const record = getSession(relayState, sessionId);
    if (!closed && record?.status === "ended") {
      res.write("event: done\ndata: {}\n\n");
      cleanup();
    }
  } catch (err) {
    logger.warn({ sessionId, tenantId, err }, "relay event stream subscribe failed");
    cleanup();
  }
});

// GET /relay/sessions/:id/events/poll?after=<seq> — a JSON poll of buffered
// events for clients that can't hold an SSE stream. React Native's fetch has
// no EventSource and no streaming response body, so the mobile companion
// polls this instead of subscribing. Same owner-binding gate + buffer source
// as the SSE endpoint (canAccessSession → getBufferedSessionEvents); returns
// the events after `after`, the highest seq seen, and whether the session has
// ended (so the poller knows to stop).
relayRouter.get("/sessions/:id/events/poll", async (req, res) => {
  const sessionId = req.params.id as string;
  const tenantId = req.auth!.tenantId;
  await hydrateSession(relayState, registry, tenantId, sessionId, warnRegistry);
  if (!canAccessSession(relayState, tenantId, req.auth!.userId, sessionId)) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  const after = Number(req.query.after ?? 0) || 0;
  // Who asks for receipts also hears of an instruction that no computer came for. Looked at first, so this answer has it.
  if (parseIncludedEventTypes(req.query.include).has(COMMAND_RECEIPT)) await reportWaitingExpired(getSession(relayState, sessionId)!);
  const buffered = await getBufferedSessionEvents(sessionId, tenantId, after);
  // lastSeq covers filtered events too, so an older companion moves past them instead of re-polling.
  const lastSeq = buffered.length ? buffered[buffered.length - 1]!.seq : after;
  const included = parseIncludedEventTypes(req.query.include);
  const sealed = sealedOptIn(req.query.include);
  // ONY-15: asked after the buffer was read, so a phone removed before this line gets none of it.
  let may = false;
  if (sealed) {
    try { may = await mayReadSealed(req.auth!); }
    catch (err) {
      logger.warn({ sessionId, tenantId, err }, "relay sealed events could not be checked");
      res.status(503).json({ error: "Try again later" });
      return;
    }
  }
  const events = buffered.filter(ev => deliverableTo(ev, included) || (may && isSealedBody(ev)));
  const record = getSession(relayState, sessionId);
  res.json({ events, lastSeq, ended: record?.status === "ended", ...(sealed && !may ? { sealed: "refused" } : {}) });
});

// GET /relay/sessions/:id/messages — SOH-03 (SHARED_CHATS, default OFF: 404): what the owner wrote into the chat of the own
// computer, from whichever place (shared-chat.ts). Same owner gate as the events; a sealed session has nothing readable.
relayRouter.get("/sessions/:id/messages", async (req, res, next) => {
  try {
    if (!sharedChatsEnabled()) throw new AppError(404, "Not found");
    const sessionId = req.params.id as string;
    const { tenantId, userId } = req.auth!;
    await hydrateSession(relayState, registry, tenantId, sessionId, warnRegistry);
    const record = getSession(relayState, sessionId);
    if (!record || !canAccessSession(relayState, tenantId, userId, sessionId) || record.sealed || !isDaemonChat(record)) {
      throw new AppError(404, "Session not found");
    }
    let commands: ControlCommandMessage[];
    // An unreadable queue is no empty chat.
    try { commands = await readControlCommands(sessionId, tenantId); }
    catch (err) {
      logger.warn({ sessionId, tenantId, err }, "relay chat messages could not be read");
      throw new AppError(503, "Try again later");
    }
    res.set("Cache-Control", "private, no-store");
    res.json(sharedChat(commands));
  } catch (err) { next(err); }
});

/** Nothing was sent and nothing that waits was lost. A `5xx`, so the phone keeps the words and their id for another try. */
const queueFull = () => new AppError(503, "The computer is not connected and too many messages already wait for it. This one was not sent. Try again when it is back.",
  undefined, "RELAY_QUEUE_FULL");

/** v2 answer for a commandId that is already claimed: only the confirmed, identical command succeeds. */
function answerClaimed(res: any, claim: Exclude<CommandClaim, "new">, commandId: string): void {
  if (claim === "conflict") throw new AppError(409, "This commandId was already used for another command");
  if (claim === "unconfirmed") {
    throw new AppError(503, "Command delivery could not be confirmed. Check the session before retrying.");
  }
  res.status(202).json({ success: true, commandId, duplicate: true });
}

// POST /relay/sessions/:id/commands — the companion sends a ControlCommand.
// zod parse (malformed → 400) → authorizeCommand (owner/lifecycle/kind →
// 404, no existence leak) → publish, CHECKING delivery (adversarial review
// P2-3: a silently-lost command must not look like a success — see
// publishControlCommand's doc). Terminal kills only end the session after
// confirmed publish. Daemon chat stays available for the next turn.
relayRouter.post("/sessions/:id/commands", async (req, res, next) => {
  try {
    const sessionId = req.params.id as string;
    if (isSealedBody(req.body) && relaySealedEnvelopeEnabled()) return await postSealed(req, res, "commands");
    let parsed: ControlCommand = ControlCommandSchema.parse(req.body);

    await hydrateSession(relayState, registry, req.auth!.tenantId, sessionId, warnRegistry);
    const known = getSession(relayState, sessionId);
    // v2 fields exist only for the owner's session with the switch on. On a sealed session only the Stop
    // travels readable, so only its random commandId does; the receipt for it comes back sealed.
    if (relayCommandReceiptsEnabled() && (!known?.sealed || parsed.type === "kill") &&
        canAccessSession(relayState, req.auth!.tenantId, req.auth!.userId, sessionId)) {
      parsed = ControlCommandV2Schema.parse(req.body);
    }
    const commandId = "commandId" in parsed ? parsed.commandId : undefined;
    const authz = authorizeCommand(relayState, req.auth!.tenantId, req.auth!.userId, sessionId, parsed);
    if (!authz.ok) {
      // A retried Stop finds its session already ended: repeat the answer it was owed.
      // commandId is only ever set for the owner's own session (above).
      const claim = commandId ? await findCommandClaim(known!, commandId, parsed) : undefined;
      if (claim === "duplicate" || claim === "conflict") return answerClaimed(res, claim, commandId!);
      throw new AppError(404, "Session not found or not steerable");
    }

    const record = getSession(relayState, sessionId)!;
    if (record.sealed && !SEALED_PLAINTEXT_COMMANDS.includes(parsed.type)) throw new AppError(409, "Sealed session: send this content sealed");
    if (commandId) {
      const claim = await claimCommand(record, commandId, parsed);
      // An unsettled claim never holds a Stop back: repeating one is harmless, losing one is not.
      if (claim !== "new" && !(claim === "unconfirmed" && parsed.type === "kill")) return answerClaimed(res, claim, commandId);
    }
    const sent = await publishControlCommand(record, parsed);
    const delivered = sent === true;
    // The same Stop, sent twice at once: the other request delivered it and ended the session.
    if (!delivered && commandId && parsed.type === "kill" && await findCommandClaim(record, commandId, parsed) === "duplicate") {
      return answerClaimed(res, "duplicate", commandId);
    }
    if (commandId) await settleCommandClaim(record, commandId, parsed, delivered);
    if (sent === "full") throw queueFull();
    if (!delivered) {
      throw new AppError(503, "Command delivery could not be confirmed. Check the session before retrying.");
    }

    if (parsed.type === "kill" && !isDaemonChat(record)) {
      endSession(relayState, sessionId);
    }
    await persistSession(relayState, registry, record, warnRegistry);

    res.status(202).json(commandId ? { success: true, commandId, duplicate: false } : { success: true });
  } catch (err) { next(err); }
});

// GET /relay/sessions/:id/commands (SSE) — the LOCAL session subscribes to
// its own inbound command stream. Same idiom as the events stream above.
relayRouter.get("/sessions/:id/commands", async (req, res) => {
  const sessionId = req.params.id as string;
  const tenantId = req.auth!.tenantId;
  await hydrateSession(relayState, registry, tenantId, sessionId, warnRegistry);
  if (!canAccessSession(relayState, tenantId, req.auth!.userId, sessionId)) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  const record = getSession(relayState, sessionId)!;
  const daemonChat = isDaemonChat(record);
  const commands = relayCommandChannel(tenantId, sessionId);
  const endSignal = relayHostEnd(tenantId, sessionId);
  if (!tryAcquireSseSlot(tenantId)) {
    res.status(429).json({ error: "Too many concurrent relay streams for this workspace." });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  if (typeof (res as any).flushHeaders === "function") (res as any).flushHeaders();

  const lastEventId = Number(req.headers["last-event-id"] ?? req.query.lastEventId ?? 0) || 0;
  let closed = false;
  let maxSeqWritten = lastEventId;
  const sub = redis.duplicate();

  function cleanup() {
    if (closed) return;
    closed = true;
    releaseSseSlot(tenantId);
    clearInterval(heartbeat);
    for (const event of ["message", "close", "ready"]) sub.removeAllListeners(event);
    sub.unsubscribe(commands).catch(() => {});
    sub.unsubscribe(endSignal).catch(() => {});
    sub.quit().catch(() => {});
    try { res.end(); } catch { /* already ended */ }
  }

  function finish() {
    if (closed) return;
    try { res.write("event: done\ndata: {}\n\n"); } finally { cleanup(); }
  }

  const sealed = sealedOptIn(req.query.include);
  // What the computer has, kept beside the queue: only a command it had may make room in a full one, and only one it never had is
  // told as expired while it is away (bus.ts). One write at a time, always the newest number; what fails is tried again in check().
  let had = 0, noted = 0;
  let noting: Promise<void> | null = null;
  const noteTaken = (): Promise<void> => noting ??= (async () => {
    try {
      while (noted < had) {
        const upTo = had;
        if (!await noteCommandsTaken(record, upTo)) return;
        noted = upTo;
      }
    } finally { noting = null; }
  })();
  const write = (cmd: ControlCommandMessage) => {
    handOver(cmd);
    if (maxSeqWritten === cmd.seq) had = cmd.seq;
    if (noted < had) void noteTaken();
  };
  const handOver = (cmd: ControlCommandMessage) => {
    if (closed) return;
    // ONY-15: a host that did not opt in never receives sealed commands.
    if (isSealedBody(cmd) && !sealed) {
      maxSeqWritten = Math.max(maxSeqWritten, cmd.seq);
      return;
    }
    if (cmd.type === "kill" && !daemonChat) record.status = "ended";
    if (cmd.seq <= maxSeqWritten) return;
    // A terminal Stop must still reach a reconnecting host. All other
    // instructions are obsolete after end, including a daemon's per-turn Stop.
    if (record.status === "ended" && (daemonChat || cmd.type !== "kill")) return;
    maxSeqWritten = cmd.seq;
    // It waited too long: the person may have acted otherwise by now. Told, never carried out late.
    if (relayCommandReceiptsEnabled() && !isSealedBody(cmd) && instructionExpired(cmd)) {
      void reportExpiredCommand(record, (cmd as { commandId: string }).commandId);
      return;
    }
    res.write(`id: ${cmd.seq}\ndata: ${JSON.stringify(cmd)}\n\n`);
    if (cmd.type === "kill" && !daemonChat) finish();
  };

  const pending: ControlCommandMessage[] = [];
  let backlogFlushed = false;

  // Pub/sub forgets what is published while this subscriber is not connected; the queue does not. Read it again
  // from the last sequence handed over, in order, before anything newer is written. If it cannot be read, end the
  // connection without `done`: the host comes back with its own cursor. Nothing is guessed.
  // `stale`: the subscriber lost or regained its connection since the read began, so messages may be missing between
  // the queue as read and `pending`. Everything in `pending` is in the queue too: drop it and read once more.
  let stale = false;
  let rereading: Promise<void> | null = null;
  const reread = (): Promise<void> => rereading ??= (async () => {
    backlogFlushed = false;
    try {
      do {
        stale = false;
        pending.length = 0;
        for (const cmd of await readControlCommands(sessionId, tenantId, maxSeqWritten)) write(cmd);
      } while (stale && !closed);
      backlogFlushed = true;
      for (const cmd of pending.splice(0)) write(cmd);
    } catch (err) {
      logger.warn({ sessionId, tenantId, err }, "relay command queue could not be read again");
      cleanup();
    } finally { rereading = null; }
  })();
  sub.on("message", (channel: string, msg: string) => {
    if (closed) return;
    try {
      if (channel === endSignal && msg === "ended") {
        record.status = "ended";
        finish();
        return;
      }
      if (channel !== commands) return;
      const cmd = JSON.parse(msg) as ControlCommandMessage;
      if (backlogFlushed && cmd.seq <= maxSeqWritten + 1) return write(cmd);
      pending.push(cmd);
      if (backlogFlushed) void reread(); // a sequence is missing in between
    } catch {
      /* ignore malformed */
    }
  });
  let dropped = false;
  sub.on("close", () => { dropped = stale = true; });
  sub.on("ready", () => {
    if (!dropped || closed) return;
    dropped = false;
    stale = true;
    // Subscribed again first, then read: nothing can fall in between. An end may have been missed too.
    void Promise.all([sub.subscribe(endSignal), sub.subscribe(commands)])
      .then(async () => {
        if (closed) return;
        stale = true;
        if (!backlogFlushed) return; // the read under way sees `stale` and reads once more
        if (await hasHostEnded(tenantId, sessionId)) {
          record.status = "ended";
          return finish();
        }
        await reread();
        await check();
      })
      .catch(cleanup);
  });

  // If pub/sub missed the terminal event, a persisted end still retires the stream.
  let checking = false;
  const check = async () => {
    if (closed || checking || !backlogFlushed) return;
    checking = true;
    try {
      await hydrateSession(relayState, registry, tenantId, sessionId, warnRegistry);
      if (closed) return;
      if (await accountEnded(req.auth!)) return finish();
      if (getSession(relayState, sessionId) !== record) return finish();
      if (record.status === "ended") {
        if (!daemonChat) {
          const missed = await readControlCommands(sessionId, tenantId, maxSeqWritten);
          const stop = missed.find(cmd => cmd.type === "kill");
          if (stop) write(stop);
        }
        return finish();
      }
      if (noted < had) void noteTaken();
      if (record.sequence.commands > maxSeqWritten) await reread();
      if (closed) return;
      res.write(`: keepalive ${Date.now()}\n\n`);
    } catch { cleanup(); } finally { checking = false; }
  };
  const heartbeat = setInterval(check, 25_000);

  req.on("close", cleanup);

  try {
    await Promise.all([sub.subscribe(endSignal), sub.subscribe(commands)]);
    if (closed) return;
    const [backlog, hostEnded] = await Promise.all([
      readControlCommands(sessionId, tenantId),
      hasHostEnded(tenantId, sessionId),
    ]);
    // Catch an end persisted between the initial ownership check and subscription.
    await hydrateSession(relayState, registry, tenantId, sessionId, warnRegistry);
    if (closed) return;
    if (getSession(relayState, sessionId) !== record) return finish();
    // The end frame may already exist while the registry update is still in flight.
    if (hostEnded) {
      record.status = "ended";
      return finish();
    }
    // Look for a terminal Stop even before the resume cursor. write() still
    // honors that cursor, so an acknowledged Stop produces only done.
    if (!daemonChat) {
      const stop = backlog.find(cmd => cmd.type === "kill") ?? pending.find(cmd => cmd.type === "kill");
      if (stop) {
        write(stop);
        return finish();
      }
    }
    // The number a computer comes back with says what it has. No more than there was: a wrong one must not hide what waits.
    had = Math.max(had, Math.min(lastEventId, record.sequence.commands));
    if (noted < had) void noteTaken();
    for (const cmd of backlog) write(cmd);
    if (stale) await reread();
    else {
      backlogFlushed = true;
      for (const cmd of pending.splice(0)) write(cmd);
    }
    // It ended while the queue was being read: the Stop may be missing in what was read. check() looks for it.
    if (record.status === "ended") await check();
  } catch (err) {
    logger.warn({ sessionId, tenantId, err }, "relay command stream subscribe failed");
    cleanup();
  }
});
