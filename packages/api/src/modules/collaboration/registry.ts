import { randomUUID } from "node:crypto";
import type { CollaborationEvent, UserPresence } from "@ai-company-os/core";
import { AppError } from "../../middleware/error";
import { load, save } from "./storage";

export function controlState(controllerUserId: string | null) {
  return { version: "room-control.v1", scope: "shared", controllerUserId, revision: randomUUID() } as const;
}

type Room = {
  leases: Record<string, { id: string; expires: number }>;
  members: string[]; control: ReturnType<typeof controlState> };
type State = {
  users: UserPresence[];
  rooms: Record<string, Room>;
  feed: CollaborationEvent[];
  generation: string;
  sequence: number;
};

export class Registry {
  deadline: number;
  readonly timestamp: string;
  constructor(readonly state: State, now: number) {
    this.timestamp = new Date(now).toISOString();
    this.deadline = now + 1000;
    // Older clients broadcast moves across all joined rooms. Preserve sequence
    // numbers without replaying those unscoped locations or actions.
    for (const event of state.feed) {
      if (event.type === "user_moved" && event.data && "from" in event.data) event.data = {};
    }
    // Legacy presence clients renew globally. Native clients opt into
    // independent leases, so switching rooms cannot renew an abandoned one.
    for (const [id, room] of Object.entries(state.rooms)) {
      for (const [uid, lease] of Object.entries(room.leases)) {
        if (lease.expires <= now) this.leave(id, uid, "timeout");
        else this.deadline = Math.min(this.deadline, lease.expires);
      }
    }
    state.users = state.users.filter(user => {
      const age = now - Date.parse(user.lastSeen);
      if (age > 90_000) {
        for (const id of Object.keys(state.rooms)) this.leave(id, user.userId, "timeout");
        return false;
      }
      this.deadline = Math.min(this.deadline, now + 90_001 - age);
      if (age > 60_000) user.status = "idle";
      return true;
    });
  }

  emit(roomId: string, userId: string, type: CollaborationEvent["type"], data: CollaborationEvent["data"]) {
    this.state.feed.unshift({ roomId, userId, type, data, timestamp: this.timestamp });
    this.state.sequence++;
    if (this.state.feed.length > 200) this.state.feed.pop();
  }

  leave(id: string, userId: string, reason?: string) {
    const room = this.state.rooms[id];
    if (!room?.members.includes(userId)) return;
    delete room.leases[userId];
    room.members = room.members.filter(uid => uid !== userId);
    const owner = room.control.controllerUserId;
    room.control = controlState(owner === userId ? null : owner);
    if (!room.members.length) delete this.state.rooms[id];
    this.emit(id, userId, "user_left", { reason, control: room.control });
  }

  snapshot(id: string) {
    const room = this.state.rooms[id];
    return {
      participants: this.state.users.filter(u => room?.members.includes(u.userId))
        .map(u => ({ ...u, currentPage: "/", currentAction: undefined })),
      control: room?.control ?? null,
    };
  }
}

// Replay only synchronous, side-effect-free edits on contention. The room
// revision is independent of heartbeat writes and changes on every roster edit.
export async function transact<T>(tenant: string, edit: (registry: Registry) => T) {
  const key = "collaboration:v1:" + tenant;
  for (let attempt = 0; attempt < 20; attempt++) {
    const [raw, now] = await load(key);
    const state: State = raw ? JSON.parse(raw) : {
      users: [], rooms: {}, feed: [], generation: randomUUID(), sequence: 0,
    };
    const registry = new Registry(state, now);
    const result = edit(registry);
    const next = JSON.stringify(state);
    if (raw === next || await save(key, raw, next, registry.deadline)) return result;
  }
  throw new AppError(503, "Room busy");
}
