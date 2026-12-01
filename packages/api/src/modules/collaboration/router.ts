import { Router, Request, Response, NextFunction } from "express";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { prisma } from "../../lib/db";
import {
  UserPresence,
  CollaborationRoom,
  CollaborationEvent,
  PRESENCE_COLORS,
} from "@ai-company-os/core";

export const collaborationRouter = Router();
collaborationRouter.use(authMiddleware);

// ---------------------------------------------------------------------------
// In-memory presence store (per-tenant isolation)
// ---------------------------------------------------------------------------

/** tenantId -> userId -> UserPresence */
const presenceStore = new Map<string, Map<string, UserPresence>>();

// Room maps are keyed by `${tenantId}|${roomId}` (see roomKey): the same public
// room id in two workspaces is two separate rooms, so membership, events and
// SSE clients can never cross a workspace boundary.

/** roomKey -> Set<userId> */
const roomMembers = new Map<string, Set<string>>();

/** roomKey -> { resourceType, resourceId } */
const roomMeta = new Map<
  string,
  { resourceType: CollaborationRoom["resourceType"]; resourceId: string }
>();

/** roomKey -> SSE response objects */
const sseClients = new Map<string, Set<Response>>();

/** tenantId -> recent CollaborationEvents (capped at 200) */
const activityFeed = new Map<string, CollaborationEvent[]>();

/** userId -> assigned color index (stable per session) */
const colorAssignments = new Map<string, string>();

/** userId -> open SSE streams (bounded per user) */
const sseCountByUser = new Map<string, number>();
const MAX_SSE_STREAMS_PER_USER = 10;

// Input bounds for client-supplied free text that is echoed to other members.
const MAX_USER_NAME = 100;
const MAX_PAGE = 512;
const MAX_ACTION = 128;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getTenantPresence(tenantId: string): Map<string, UserPresence> {
  let m = presenceStore.get(tenantId);
  if (!m) {
    m = new Map();
    presenceStore.set(tenantId, m);
  }
  return m;
}

function assignColor(userId: string): string {
  let c = colorAssignments.get(userId);
  if (!c) {
    c = PRESENCE_COLORS[colorAssignments.size % PRESENCE_COLORS.length];
    colorAssignments.set(userId, c);
  }
  return c;
}

const KEY_SEP = "|";

function roomKey(tenantId: string, roomId: string): string {
  return `${tenantId}${KEY_SEP}${roomId}`;
}

/** The client-facing room id of an internal key. */
function publicRoomId(key: string): string {
  return key.slice(key.indexOf(KEY_SEP) + 1);
}

function boundedText(value: unknown, max: number, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new AppError(400, `${field} must be a string`);
  return value.slice(0, max);
}

function broadcastToRoom(key: string, event: CollaborationEvent) {
  const clients = sseClients.get(key);
  if (!clients) return;
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) {
    try {
      res.write(data);
    } catch {
      clients.delete(res);
    }
  }
}

function pushActivity(tenantId: string, event: CollaborationEvent) {
  let feed = activityFeed.get(tenantId);
  if (!feed) {
    feed = [];
    activityFeed.set(tenantId, feed);
  }
  feed.unshift(event);
  if (feed.length > 200) feed.length = 200;
}

function parseRoomId(roomId: string): {
  resourceType: CollaborationRoom["resourceType"];
  resourceId: string;
} | null {
  const parts = roomId.split(":");
  if (parts.length !== 2) return null;
  const validTypes = ["company", "pipeline", "agent", "draft", "settings"];
  if (!validTypes.includes(parts[0])) return null;
  return {
    resourceType: parts[0] as CollaborationRoom["resourceType"],
    resourceId: parts[1],
  };
}

const ROOM_ID_RE = /^(company|pipeline|agent|draft):[A-Za-z0-9_-]{1,64}$/;
const SETTINGS_ROOM = "settings:global";

/**
 * Resolve a client-supplied room id to a resource the caller's workspace owns.
 * Unknown ids, malformed ids and other workspaces' resources are all the same
 * 404, so the response does not reveal whether a resource exists elsewhere.
 */
async function authorizeRoom(
  tenantId: string,
  roomId: string,
): Promise<{ resourceType: CollaborationRoom["resourceType"]; resourceId: string }> {
  if (roomId === SETTINGS_ROOM) return { resourceType: "settings", resourceId: "global" };
  const parsed = ROOM_ID_RE.test(roomId) ? parseRoomId(roomId) : null;
  if (!parsed) throw new AppError(404, "Room not found");
  const { resourceType, resourceId } = parsed;
  const id = resourceId;
  let owned: { id: string } | null = null;
  switch (resourceType) {
    case "company":
      owned = await prisma.company.findFirst({ where: { id, tenantId }, select: { id: true } });
      break;
    case "pipeline":
      owned = await prisma.pipeline.findFirst({
        where: { id, company: { tenantId } },
        select: { id: true },
      });
      break;
    case "agent":
      owned = await prisma.agent.findFirst({
        where: { id, company: { tenantId } },
        select: { id: true },
      });
      break;
    case "draft":
      owned = await prisma.draft.findFirst({
        where: { id, company: { tenantId } },
        select: { id: true },
      });
      break;
    default:
      break;
  }
  if (!owned) throw new AppError(404, "Room not found");
  return parsed;
}

// ---------------------------------------------------------------------------
// Cleanup interval — mark idle/offline users every 15s
// ---------------------------------------------------------------------------

setInterval(() => {
  const now = Date.now();
  for (const [_tenantId, users] of presenceStore) {
    for (const [userId, presence] of users) {
      const elapsed = now - new Date(presence.lastSeen).getTime();
      if (elapsed > 90_000) {
        // Offline — remove from all rooms and delete presence
        for (const [roomId, members] of roomMembers) {
          if (members.has(userId)) {
            members.delete(userId);
            const event: CollaborationEvent = {
              type: "user_left",
              userId,
              roomId: publicRoomId(roomId),
              data: { reason: "timeout" },
              timestamp: new Date().toISOString(),
            };
            broadcastToRoom(roomId, event);
            if (members.size === 0) {
              roomMembers.delete(roomId);
              roomMeta.delete(roomId);
            }
          }
        }
        users.delete(userId);
        colorAssignments.delete(userId);
      } else if (elapsed > 60_000 && presence.status === "online") {
        presence.status = "idle";
      }
    }
  }
}, 15_000).unref();

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// GET /collaboration/presence — all online users in tenant
collaborationRouter.get(
  "/presence",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = req.auth!.tenantId;
      const users = getTenantPresence(tenantId);
      res.json(Array.from(users.values()));
    } catch (err) {
      next(err);
    }
  }
);

// POST /collaboration/presence/heartbeat — update current user's presence
collaborationRouter.post(
  "/presence/heartbeat",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = req.auth!;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const page = boundedText(body.page, MAX_PAGE, "page");
      const action = boundedText(body.action, MAX_ACTION, "action");
      const userName = boundedText(body.userName, MAX_USER_NAME, "userName");

      const users = getTenantPresence(tenantId);
      const existing = users.get(userId);

      const presence: UserPresence = {
        userId,
        userName: userName ?? existing?.userName ?? "User",
        avatarUrl: existing?.avatarUrl,
        color: assignColor(userId),
        currentPage: page ?? existing?.currentPage ?? "/",
        currentAction: action ?? existing?.currentAction,
        lastSeen: new Date().toISOString(),
        status: "online",
      };

      const pageMoved = existing && existing.currentPage !== presence.currentPage;
      users.set(userId, presence);

      // If the user moved pages, broadcast user_moved to rooms they are in
      if (pageMoved) {
        const prefix = `${tenantId}${KEY_SEP}`;
        for (const [key, members] of roomMembers) {
          if (key.startsWith(prefix) && members.has(userId)) {
            const event: CollaborationEvent = {
              type: "user_moved",
              userId,
              roomId: publicRoomId(key),
              data: {
                from: existing!.currentPage,
                to: presence.currentPage,
                action: presence.currentAction,
              },
              timestamp: presence.lastSeen,
            };
            broadcastToRoom(key, event);
            pushActivity(tenantId, event);
          }
        }
      }

      res.json(presence);
    } catch (err) {
      next(err);
    }
  }
);

// GET /collaboration/rooms/:roomId — get room participants
collaborationRouter.get(
  "/rooms/:roomId",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = req.auth!.tenantId;
      const roomId = req.params.roomId as string;
      const authorized = await authorizeRoom(tenantId, roomId);
      const key = roomKey(tenantId, roomId);

      const members = roomMembers.get(key);
      const users = getTenantPresence(tenantId);
      const meta = roomMeta.get(key) ?? authorized;

      const participants: UserPresence[] = [];
      if (members) {
        for (const uid of members) {
          const p = users.get(uid);
          if (p) participants.push(p);
        }
      }

      const room: CollaborationRoom = {
        roomId,
        participants,
        resourceType: meta?.resourceType ?? "company",
        resourceId: meta?.resourceId ?? roomId,
      };

      res.json(room);
    } catch (err) {
      next(err);
    }
  }
);

// GET /collaboration/rooms/:roomId/events — SSE stream
collaborationRouter.get(
  "/rooms/:roomId/events",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = req.auth!;
      const roomId = req.params.roomId as string;
      await authorizeRoom(tenantId, roomId);
      const key = roomKey(tenantId, roomId);

      const open = sseCountByUser.get(userId) ?? 0;
      if (open >= MAX_SSE_STREAMS_PER_USER) {
        throw new AppError(429, "Too many open event streams");
      }
      sseCountByUser.set(userId, open + 1);

      // Everything acquired for this stream is released exactly once, whether
      // the client disconnects or the setup below fails part-way.
      let clients: Set<Response> | undefined;
      let keepAlive: ReturnType<typeof setInterval> | undefined;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (keepAlive) clearInterval(keepAlive);
        clients?.delete(res);
        if (clients?.size === 0) sseClients.delete(key);
        const left = (sseCountByUser.get(userId) ?? 1) - 1;
        if (left <= 0) sseCountByUser.delete(userId);
        else sseCountByUser.set(userId, left);
      };
      req.on("close", release);

      try {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(":\n\n"); // SSE comment to establish connection

        clients = sseClients.get(key);
        if (!clients) {
          clients = new Set();
          sseClients.set(key, clients);
        }
        clients.add(res);

        // Send initial presence snapshot
        const members = roomMembers.get(key);
        const users = getTenantPresence(tenantId);
        const participants: UserPresence[] = [];
        if (members) {
          for (const uid of members) {
            const p = users.get(uid);
            if (p) participants.push(p);
          }
        }
        res.write(`data: ${JSON.stringify({ type: "snapshot", participants })}\n\n`);

        // Heartbeat to keep connection alive
        keepAlive = setInterval(() => {
          try {
            res.write(":\n\n");
          } catch {
            release();
          }
        }, 25_000);
      } catch (err) {
        release();
        throw err;
      }
    } catch (err) {
      next(err);
    }
  }
);

// POST /collaboration/rooms/:roomId/join — join a room
collaborationRouter.post(
  "/rooms/:roomId/join",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = req.auth!;
      const roomId = req.params.roomId as string;
      const userName = boundedText((req.body ?? {}).userName, MAX_USER_NAME, "userName");

      // The room must be a resource of the caller's own workspace.
      const parsed = await authorizeRoom(tenantId, roomId);
      const key = roomKey(tenantId, roomId);

      // Ensure user has a presence entry
      const users = getTenantPresence(tenantId);
      if (!users.has(userId)) {
        users.set(userId, {
          userId,
          userName: userName ?? "User",
          color: assignColor(userId),
          currentPage: "/",
          lastSeen: new Date().toISOString(),
          status: "online",
        });
      }

      // Add to room
      let members = roomMembers.get(key);
      if (!members) {
        members = new Set();
        roomMembers.set(key, members);
      }
      members.add(userId);

      roomMeta.set(key, {
        resourceType: parsed.resourceType,
        resourceId: parsed.resourceId,
      });

      const event: CollaborationEvent = {
        type: "user_joined",
        userId,
        roomId,
        data: { userName: users.get(userId)!.userName },
        timestamp: new Date().toISOString(),
      };
      broadcastToRoom(key, event);
      pushActivity(tenantId, event);

      res.json({ joined: true, roomId, members: members.size });
    } catch (err) {
      next(err);
    }
  }
);

// POST /collaboration/rooms/:roomId/leave — leave a room
collaborationRouter.post(
  "/rooms/:roomId/leave",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = req.auth!;
      const roomId = req.params.roomId as string;

      if (roomId !== SETTINGS_ROOM && !ROOM_ID_RE.test(roomId)) {
        throw new AppError(404, "Room not found");
      }
      // Keyed by the caller's workspace: only their own membership can change.
      const key = roomKey(tenantId, roomId);
      const members = roomMembers.get(key);
      if (members) {
        members.delete(userId);
        if (members.size === 0) {
          roomMembers.delete(key);
          roomMeta.delete(key);
        }
      }

      const event: CollaborationEvent = {
        type: "user_left",
        userId,
        roomId,
        data: {},
        timestamp: new Date().toISOString(),
      };
      broadcastToRoom(key, event);
      pushActivity(tenantId, event);

      res.json({ left: true, roomId });
    } catch (err) {
      next(err);
    }
  }
);

// GET /collaboration/activity — recent collaboration activity feed
collaborationRouter.get(
  "/activity",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = req.auth!.tenantId;
      const limit = Math.min(Number(req.query.limit) || 50, 200);
      const feed = activityFeed.get(tenantId) ?? [];
      res.json(feed.slice(0, limit));
    } catch (err) {
      next(err);
    }
  }
);
