import { runWithTenant } from "../../lib/tenant-context";
import { isAccountClosed } from "../../lib/account-closure";
import { sessionEnded } from "../../lib/session-version";
import { memberCompany } from "../../lib/company-scope";
import { randomUUID } from "node:crypto";
import { controlState, transact, type Registry } from "./registry";
import { z } from "zod";
import { Router, Request, Response, NextFunction } from "express";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { prisma } from "../../lib/db";
import {
  CollaborationRoom,
  PRESENCE_COLORS,
} from "@ai-company-os/core";

export const collaborationRouter = Router();
collaborationRouter.use(authMiddleware);

const revision = z.string().uuid();
const controlCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("claim"), leaseId: revision.optional(), expectedRevision: revision }).strict(),
  z.object({ action: z.literal("transfer"), leaseId: revision.optional(), expectedRevision: revision, targetUserId: z.string().min(1) }).strict(),
  z.object({ action: z.literal("release"), leaseId: revision.optional(), expectedRevision: revision }).strict(),
]);

/** userId -> open SSE streams (bounded per user) */
const sseCountByUser = new Map<string, number>();
const MAX_SSE_STREAMS_PER_USER = 10;

// Input bounds for client-supplied free text that is echoed to other members.
const MAX_USER_NAME = 100;
const MAX_PAGE = 512;
const MAX_ACTION = 128;

function boundedText(value: unknown, max: number, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new AppError(400, `${field} must be a string`);
  return value.slice(0, max);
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
  actor: { tenantId: string; userId: string },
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
      owned = await prisma.company.findFirst({ where: { id, ...memberCompany(actor) }, select: { id: true } });
      break;
    case "pipeline":
      owned = await prisma.pipeline.findFirst({
        where: { id, company: memberCompany(actor) },
        select: { id: true },
      });
      break;
    case "agent":
      owned = await prisma.agent.findFirst({
        where: { id, company: memberCompany(actor) },
        select: { id: true },
      });
      break;
    case "draft":
      owned = await prisma.draft.findFirst({
        where: { id, company: memberCompany(actor) },
        select: { id: true },
      });
      break;
    default:
      break;
  }
  if (!owned) throw new AppError(404, "Room not found");
  return parsed;
}

function route(run: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try { await run(req, res); } catch (error) { next(error); }
  };
}

collaborationRouter.get("/presence", route(async (req, res) => {
  res.json(await transact(req.auth!.tenantId, r => r.state.users.map(user =>
    user.userId === req.auth!.userId ? user : { ...user, currentPage: "/", currentAction: undefined })));
}));

function online(r: Registry, userId: string, userName?: string) {
  let user = r.state.users.find(u => u.userId === userId);
  if (!user) {
    user = {
      userId, userName: userName ?? "User", currentPage: "/", status: "online",
      lastSeen: r.timestamp, color: PRESENCE_COLORS[r.state.users.length % PRESENCE_COLORS.length],
    };
    r.state.users.push(user);
  }
  user.lastSeen = r.timestamp;
  user.status = "online";
  return user;
}

collaborationRouter.post("/presence/heartbeat", route(async (req, res) => {
  const { tenantId, userId } = req.auth!;
  const scoped = req.body?.roomId;
  if (scoped !== undefined) {
    if (typeof scoped !== "string" || !revision.safeParse(req.body.leaseId).success) {
      throw new AppError(400, "Invalid heartbeat");
    }
    await authorizeRoom(req.auth!, scoped);
  }
  const page = boundedText(req.body?.page, MAX_PAGE, "page");
  const action = boundedText(req.body?.action, MAX_ACTION, "action");
  const name = boundedText(req.body?.userName, MAX_USER_NAME, "userName");
  res.json(await transact(tenantId, r => {
    if (scoped !== undefined) {
      const lease = r.state.rooms[scoped]?.leases[userId];
      if (!lease || lease.id !== req.body.leaseId) throw new AppError(409, "Room changed");
      lease.expires = Date.parse(r.timestamp) + 90_001;
    }
    const user = online(r, userId, name);
    const from = user.currentPage;
    user.userName = name ?? user.userName;
    user.currentPage = page ?? from;
    user.currentAction = action;
    if (from !== user.currentPage) {
      for (const [id, room] of Object.entries(r.state.rooms)) {
        if (id === scoped && room.members.includes(userId)) r.emit(id, userId, "user_moved", { to: page, action });
      }
    }
    return user;
  }));
}));

collaborationRouter.get("/rooms/:roomId", route(async (req, res) => {
  const { tenantId } = req.auth!;
  const roomId = req.params.roomId as string;
  const resource = await authorizeRoom(req.auth!, roomId);
  res.json(await transact(tenantId, r => ({ roomId, viewerUserId: req.auth!.userId, ...resource, ...r.snapshot(roomId) })));
}));

collaborationRouter.post("/rooms/:roomId/join", route(async (req, res) => {
  const { tenantId, userId } = req.auth!;
  const roomId = req.params.roomId as string;
  const name = boundedText(req.body?.userName, MAX_USER_NAME, "userName");
  await authorizeRoom(req.auth!, roomId);
  res.json(await transact(tenantId, r => {
    const { userName } = online(r, userId, name);
    const room = r.state.rooms[roomId] ??= { leases: {}, members: [], control: controlState(null) };
    const leaseId = req.body?.scoped === true ? randomUUID() : undefined;
    if (leaseId || room.leases[userId]) {
      // A new lease supersedes the old tab without inheriting its claim.
      const owner = room.control.controllerUserId;
      room.control = controlState(owner === userId ? null : owner);
      if (leaseId) room.leases[userId] = { id: leaseId, expires: Date.parse(r.timestamp) + 90_001 };
      else delete room.leases[userId];
    }
    if (!room.members.includes(userId)) {
      room.members.push(userId);
      room.control = controlState(room.control.controllerUserId);
    }
    r.emit(roomId, userId, "user_joined", { userName, control: room.control });
    return { joined: true, leaseId, roomId, members: room.members.length, control: room.control };
  }));
}));

collaborationRouter.post("/rooms/:roomId/leave", route(async (req, res) => {
  const { tenantId, userId } = req.auth!;
  const roomId = req.params.roomId as string;
  if (roomId !== SETTINGS_ROOM && !ROOM_ID_RE.test(roomId)) throw new AppError(404, "Room not found");
  const expected = req.body?.expectedRevision;
  await transact(tenantId, r => {
    const room = r.state.rooms[roomId];
    if (room?.leases[userId]?.id !== req.body?.leaseId ||
        (expected !== undefined && room?.control.revision !== expected)) {
      throw new AppError(409, "Room changed");
    }
    r.leave(roomId, userId);
  });
  res.json({ left: true, roomId });
}));

// Advisory only. A room controller receives no resource or execution grants.
collaborationRouter.post("/rooms/:roomId/control", route(async (req, res) => {
  const { tenantId, userId } = req.auth!;
  const roomId = req.params.roomId as string;
  await authorizeRoom(req.auth!, roomId);
  const parsed = controlCommand.safeParse(req.body);
  if (!parsed.success) throw new AppError(400, "Invalid control request");
  const command = parsed.data;
  const target = command.action === "transfer" ? command.targetUserId : null;
  const unavailable = new AppError(409, "Control unavailable");
  if (target !== null) {
    if (target === userId || !await transact(tenantId, r => {
      const room = r.state.rooms[roomId];
      return room?.control.controllerUserId === userId && room.members.includes(target);
    })) throw unavailable;
    await authorizeRoom({ tenantId, userId: target }, roomId);
    const active = await prisma.user.findFirst({ where: { id: target, tenantId }, select: { id: true } });
    if (!active) throw unavailable;
  }
  res.json(await transact(tenantId, r => {
    const room = r.state.rooms[roomId];
    if (!room?.members.includes(userId) || room.leases[userId]?.id !== command.leaseId ||
        room.control.revision !== command.expectedRevision ||
        room.control.controllerUserId !== (command.action === "claim" ? null : userId) ||
        (target !== null && !room.members.includes(target))) throw unavailable;
    const control = controlState(command.action === "claim" ? userId : target);
    room.control = control;
    r.emit(roomId, userId, "user_action", { action: command.action, control });
    return { roomId, control };
  }));
}));

collaborationRouter.get("/activity", route(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const events = await transact(req.auth!.tenantId, r => r.state.feed.slice(0, limit));
  const visible = new Set<string>();
  for (const id of new Set(events.map(event => event.roomId))) {
    try {
      await authorizeRoom(req.auth!, id);
      visible.add(id);
    } catch (err) {
      if (!(err instanceof AppError && err.statusCode === 404)) throw err;
    }
  }
  res.json(events.filter(event => visible.has(event.roomId)));
}));

// One read per watched tenant. Snapshot and cursor come from the same
// transaction. A truncated feed or an expired key requires a new snapshot.
type Stream = (r?: Registry) => Promise<void>;
const streams = new Map<string, Set<Stream>>();
const polling = new Set<string>();
export async function pollRooms(tenant: string) {
  const clients = streams.get(tenant);
  if (!clients || polling.has(tenant)) return;
  polling.add(tenant);
  const listeners = [...clients];
  try {
    const r = await transact(tenant, value => value);
    await Promise.all(listeners.map(listener => listener(r)));
  } catch {
    for (const listener of listeners) listener();
  } finally {
    polling.delete(tenant);
  }
}
setInterval(() => {
  for (const tenant of streams.keys()) void pollRooms(tenant);
}, 500).unref();

collaborationRouter.get("/rooms/:roomId/events", route(async (req, res) => {
  const session = req.auth!;
  const { tenantId, userId } = session;
  const roomId = req.params.roomId as string;
  await authorizeRoom(session, roomId);
  const initial = await transact(tenantId, value => value);
  if (res.destroyed) return;
  const open = sseCountByUser.get(userId) ?? 0;
  if (open >= MAX_SSE_STREAMS_PER_USER) throw new AppError(429, "Too many open event streams");
  sseCountByUser.set(userId, open + 1);
  const clients = streams.get(tenantId) ?? new Set<Stream>();
  let released = false;
  let cursor = -1;
  let generation = "";
  let lastWrite = 0;
  function release() {
    if (released) return;
    released = true;
    clients.delete(send);
    if (!clients.size) streams.delete(tenantId);
    const left = (sseCountByUser.get(userId) ?? 1) - 1;
    if (left <= 0) sseCountByUser.delete(userId);
    else sseCountByUser.set(userId, left);
  }
  function write(value?: unknown) {
    if (!res.write(value ? `data: ${JSON.stringify(value)}\n\n` : ":\n\n")) throw new Error("Slow stream");
    lastWrite = Date.now();
  }
  async function send(r?: Registry) {
    if (released) return;
    try {
      if (!r) throw new Error("Stream unavailable");
      // Polling runs outside the HTTP tenant context.
      await runWithTenant(tenantId, async () => {
        await authorizeRoom({ tenantId, userId }, roomId);
        if (await isAccountClosed(tenantId, userId)) throw new Error("Account closed");
        if (await sessionEnded(session)) throw new Error("Signed out");
      });
      if (released) return;
      const state = r.state;
      const count = state.sequence - cursor;
      if (generation !== state.generation || count > state.feed.length) {
        write({ type: "snapshot", ...r.snapshot(roomId) });
      } else {
        for (const event of state.feed.slice(0, count).reverse()) {
          if (event.roomId === roomId) write(event);
        }
      }
      generation = state.generation;
      cursor = state.sequence;
      if (Date.now() - lastWrite > 25_000) write();
    } catch {
      release();
      res.destroy();
    }
  }
  req.on("close", release);
  res.on?.("close", release);
  try {
    res.writeHead(200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-cache",
      Connection: "keep-alive", "X-Accel-Buffering": "no",
    });
    write();
    streams.set(tenantId, clients);
    await send(initial);
    if (!released) clients.add(send);
  } catch (error) {
    release();
    throw error;
  }
}));
