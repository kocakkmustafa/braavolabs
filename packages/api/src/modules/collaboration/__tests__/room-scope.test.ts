/**
 * Collaboration rooms are scoped to the caller's workspace.
 *
 * Hermetic: the data layer is a small in-memory fake and handlers are invoked
 * directly. Pins that a room can only be joined, read or streamed when the
 * resource behind it belongs to the caller's workspace, that events never reach
 * another workspace's streams (even for a shared public room id), and that
 * client-supplied text is bounded.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const owners = vi.hoisted(() => ({
  company: new Map<string, string>(),
  pipeline: new Map<string, string>(),
  agent: new Map<string, string>(),
  draft: new Map<string, string>(),
}));

function fakeModel(table: Map<string, string>) {
  return {
    findFirst: vi.fn(async ({ where }: { where: { id: string; tenantId?: string; company?: { tenantId: string } } }) => {
      const tenant = where.tenantId ?? where.company?.tenantId;
      return table.get(where.id) === tenant ? { id: where.id } : null;
    }),
  };
}

const lookup = vi.hoisted(() => vi.fn<() => Promise<{ id: string } | null>>());
vi.mock("../../../lib/db", () => ({
  prisma: {
    user: { findFirst: lookup },
    company: fakeModel(owners.company),
    pipeline: fakeModel(owners.pipeline),
    agent: fakeModel(owners.agent),
    draft: fakeModel(owners.draft),
  },
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock("../storage", () => {
  const store = new Map<string, string>();
  return {
    load: async (key: string) => [store.get(key) ?? "", Date.now()],
    save: async (key: string, before: string, after: string) => {
      if ((store.get(key) ?? "") !== before) return false;
      store.set(key, after);
      return true;
    },
  };
});

import { collaborationRouter, pollRooms } from "../router";

type Auth = { userId: string; tenantId: string; role: string };
const A1: Auth = { userId: "user-a1", tenantId: "tenant-A", role: "MEMBER" };
const A2: Auth = { userId: "user-a2", tenantId: "tenant-A", role: "MEMBER" };
const B1: Auth = { userId: "user-b1", tenantId: "tenant-B", role: "MEMBER" };

function handler(method: "get" | "post", path: string) {
  const layer = (collaborationRouter as any).stack.find(
    (l: any) => l.route?.path === path && l.route.methods[method],
  );
  return layer.route.stack.at(-1).handle as (req: any, res: any, next: (e?: unknown) => void) => Promise<void>;
}

function makeRes() {
  return {
    statusCode: 200,
    body: undefined as unknown,
    chunks: [] as string[],
    headWritten: false,
    destroy: vi.fn(),
    status(code: number) { this.statusCode = code; return this; },
    json(value: unknown) { this.body = value; return this; },
    writeHead() { this.headWritten = true; },
    write(chunk: string) { this.chunks.push(chunk); return true; },
  };
}

async function call(
  method: "get" | "post",
  path: string,
  auth: Auth,
  roomId?: string,
  body: Record<string, unknown> = {},
) {
  const res = makeRes();
  const req = Object.assign(new EventEmitter(), {
    auth,
    params: roomId === undefined ? {} : { roomId },
    body,
    query: {},
  });
  let error: any;
  await handler(method, path)(req, res, (e) => { error = e; });
  await pollRooms(auth.tenantId);
  return { req, res, error };
}

const join = (auth: Auth, roomId: string, body: Record<string, unknown> = {}) =>
  call("post", "/rooms/:roomId/join", auth, roomId, body);
// Streams opened by a test are closed afterwards: the router keeps module-level
// state, and per-user stream counts must not leak between tests.
const openStreams: EventEmitter[] = [];
const stream = async (auth: Auth, roomId: string) => {
  const result = await call("get", "/rooms/:roomId/events", auth, roomId);
  if (result.error === undefined) openStreams.push(result.req);
  return result;
};
const room = (auth: Auth, roomId: string) => call("get", "/rooms/:roomId", auth, roomId);
const leave = (auth: Auth, roomId: string) => call("post", "/rooms/:roomId/leave", auth, roomId);
const heartbeat = (auth: Auth, body: Record<string, unknown>) =>
  call("post", "/presence/heartbeat", auth, undefined, body);

const events = (res: ReturnType<typeof makeRes>) =>
  res.chunks
    .filter((c) => c.startsWith("data: "))
    .map((c) => JSON.parse(c.slice(6)) as Record<string, any>);

afterEach(() => {
  for (const req of openStreams.splice(0)) req.emit("close");
});

beforeEach(() => {
  for (const t of Object.values(owners)) t.clear();
  owners.company.set("co-A", "tenant-A");
  owners.company.set("co-B", "tenant-B");
  owners.pipeline.set("pl-A", "tenant-A");
  owners.agent.set("ag-A", "tenant-A");
  owners.draft.set("dr-A", "tenant-A");
});

describe("rooms of another workspace are not reachable", () => {
  for (const roomId of ["company:co-A", "pipeline:pl-A", "agent:ag-A", "draft:dr-A"]) {
    it(`join ${roomId} from another workspace is refused and creates no membership`, async () => {
      const { error, res } = await join(B1, roomId);
      expect(error).toMatchObject({ statusCode: 404 });
      expect(res.body).toBeUndefined();

      // The owner's view of the room shows no participants from the other side.
      await join(A1, roomId);
      const view = await room(A1, roomId);
      expect((view.res.body as any).participants.map((p: any) => p.userId)).toEqual(["user-a1"]);
    });

    it(`event stream for ${roomId} from another workspace is refused before any headers`, async () => {
      const { error, res } = await stream(B1, roomId);
      expect(error).toMatchObject({ statusCode: 404 });
      expect(res.headWritten).toBe(false);
      expect(res.chunks).toEqual([]);
    });

    it(`room read for ${roomId} from another workspace is refused`, async () => {
      const { error, res } = await room(B1, roomId);
      expect(error).toMatchObject({ statusCode: 404 });
      expect(res.body).toBeUndefined();
    });
  }

  it("answers an unknown resource exactly like another workspace's resource", async () => {
    const foreign = await join(B1, "company:co-A");
    const unknown = await join(B1, "company:does-not-exist");
    expect(foreign.error).toMatchObject({ statusCode: 404, message: unknown.error.message });
  });

  it("rejects malformed room ids", async () => {
    for (const roomId of [
      "company",
      "company:",
      "company:a:b",
      "company:../x",
      "unknown:co-A",
      "settings:other",
      `company:${"a".repeat(65)}`,
    ]) {
      expect((await join(A1, roomId)).error).toMatchObject({ statusCode: 404 });
      expect((await stream(A1, roomId)).error).toMatchObject({ statusCode: 404 });
    }
  });

  it("another workspace cannot remove a member by leaving the same room id", async () => {
    await join(A1, "settings:global");
    await join(B1, "settings:global");
    await leave(B1, "settings:global");
    const view = await room(A1, "settings:global");
    expect((view.res.body as any).participants.map((p: any) => p.userId)).toEqual(["user-a1"]);
  });
});

describe("events stay inside the workspace", () => {
  it("a shared public room id does not bridge two workspaces", async () => {
    const a = await stream(A1, "settings:global");
    const b = await stream(B1, "settings:global");
    a.res.chunks.length = 0;
    b.res.chunks.length = 0;

    await join(A2, "settings:global", { userName: "Alice Two" });

    expect(events(a.res).map((e) => e.type)).toEqual(["user_joined"]);
    expect(events(b.res)).toEqual([]);
  });

  it("members of the same workspace do receive each other's events, with the public room id", async () => {
    await join(A1, "company:co-A");
    const a = await stream(A1, "company:co-A");
    a.res.chunks.length = 0;
    await join(A2, "company:co-A");
    const [event] = events(a.res);
    expect(event).toMatchObject({ type: "user_joined", userId: "user-a2", roomId: "company:co-A" });
    expect(JSON.stringify(event)).not.toContain("tenant-A");
  });

  it("a page move is only announced to rooms of the mover's workspace", async () => {
    await join(A1, "settings:global");
    await join(B1, "settings:global");
    const b = await stream(B1, "settings:global");
    await heartbeat(A1, { page: "/one" });
    b.res.chunks.length = 0;
    await heartbeat(A1, { page: "/two" });
    expect(events(b.res)).toEqual([]);
  });

  it("a leave request for another workspace's room changes nothing and announces nothing", async () => {
    await join(A1, "draft:dr-A");
    const a = await stream(A1, "draft:dr-A");
    a.res.chunks.length = 0;
    await leave(B1, "draft:dr-A");
    expect(events(a.res)).toEqual([]);
    const view = await room(A1, "draft:dr-A");
    expect((view.res.body as any).participants.map((p: any) => p.userId)).toEqual(["user-a1"]);
  });

  it("a page move reaches the mover's room mates and nobody in another workspace", async () => {
    const lease = (await join(A1, "settings:global", { scoped: true })).res.body as { leaseId: string };
    await join(A2, "settings:global");
    await join(B1, "settings:global");
    await heartbeat(A1, { page: "/one" });
    const mate = await stream(A2, "settings:global");
    const outsider = await stream(B1, "settings:global");
    mate.res.chunks.length = 0;
    outsider.res.chunks.length = 0;
    await heartbeat(A1, { page: "/two", roomId: "settings:global", leaseId: lease.leaseId });
    expect(events(mate.res)).toEqual([
      expect.objectContaining({ type: "user_moved", userId: "user-a1", roomId: "settings:global" }),
    ]);
    expect(events(outsider.res)).toEqual([]);
  });

  it("keeps another room's page and action out of presence and both snapshots", async () => {
    await join(A1, "settings:global");
    const lease = (await join(A1, "company:co-A", { scoped: true })).res.body as { leaseId: string };
    await heartbeat(A1, { page: "/private-page", action: "private-action", roomId: "company:co-A", leaseId: lease.leaseId });
    const view = (await room(A2, "settings:global")).res.body;
    const live = events((await stream(A2, "settings:global")).res)[0];
    const presence = (await call("get", "/presence", A2)).res.body;
    for (const value of [view, live, presence]) {
      expect(JSON.stringify(value)).toContain(A1.userId);
      expect(JSON.stringify(value)).not.toMatch(/private-page|private-action/);
    }
  });

  it("drops a revoked room stream and hides its feed on the next poll", async () => {
    owners.company.set("temporary", A1.tenantId);
    const roomId = "company:temporary";
    await join(A1, roomId);
    const event = expect.objectContaining({ roomId });
    expect((await call("get", "/activity", A1)).res.body).toContainEqual(event);
    const { res } = await stream(A1, roomId);
    const before = res.chunks.length;
    owners.company.delete("temporary");
    await pollRooms(A1.tenantId);
    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(res.chunks).toHaveLength(before);
    expect((await call("get", "/activity", A1)).res.body).not.toContainEqual(event);
  });

  it("the activity feed and presence list are per workspace", async () => {
    await join(A1, "company:co-A");
    await heartbeat(A1, { page: "/a" });
    const feedB = (await call("get", "/activity", B1)).res.body as Array<{ userId: string }>;
    expect(feedB.some((e) => e.userId.startsWith("user-a"))).toBe(false);
    const presenceB = (await call("get", "/presence", B1)).res.body as Array<{ userId: string }>;
    expect(presenceB.some((p) => p.userId.startsWith("user-a"))).toBe(false);
    const presenceA = (await call("get", "/presence", A1)).res.body as Array<{ userId: string }>;
    expect(presenceA.some((p) => p.userId === "user-a1")).toBe(true);
  });
});

describe("client-supplied values are bounded", () => {
  it("truncates a long display name on join and heartbeat", async () => {
    await join(A1, "settings:global", { userName: "x".repeat(5000) });
    const hb = await heartbeat(A1, {
      userName: "y".repeat(5000),
      page: "/".repeat(5000),
      action: "z".repeat(5000),
    });
    const presence = hb.res.body as any;
    expect(presence.userName).toHaveLength(100);
    expect(presence.currentPage).toHaveLength(512);
    expect(presence.currentAction).toHaveLength(128);
  });

  it("rejects non-string values", async () => {
    expect((await heartbeat(A1, { userName: { big: "object" } })).error).toMatchObject({ statusCode: 400 });
    expect((await join(A1, "settings:global", { userName: 5 })).error).toMatchObject({ statusCode: 400 });
  });

  it("does not leak the stream slot when setting up the response fails", async () => {
    const failing = async () => {
      const res = makeRes();
      res.writeHead = () => { throw new Error("socket gone"); };
      const req = Object.assign(new EventEmitter(), {
        auth: A2, params: { roomId: "settings:global" }, body: {}, query: {},
      });
      let error: any;
      await handler("get", "/rooms/:roomId/events")(req, res, (e) => { error = e; });
      return error;
    };
    // More failures than the per-user limit: none of them may keep a slot.
    for (let i = 0; i < 15; i += 1) {
      expect(await failing()).toMatchObject({ message: "socket gone" });
    }
    const ok = await stream(A2, "settings:global");
    expect(ok.error).toBeUndefined();
    expect(ok.res.headWritten).toBe(true);
    ok.req.emit("close");
  });

  it("releases a stream slot only once when close fires repeatedly", async () => {
    const a = await stream(A2, "settings:global");
    a.req.emit("close");
    a.req.emit("close");
    const opened: Array<Awaited<ReturnType<typeof stream>>> = [];
    for (let i = 0; i < 10; i += 1) opened.push(await stream(A2, "settings:global"));
    expect(opened.every((o) => o.error === undefined)).toBe(true);
    expect((await stream(A2, "settings:global")).error).toMatchObject({ statusCode: 429 });
    for (const o of opened) o.req.emit("close");
  });

  it("limits open event streams per user", async () => {
    const opened: Array<Awaited<ReturnType<typeof stream>>> = [];
    for (let i = 0; i < 10; i += 1) opened.push(await stream(A2, "settings:global"));
    expect(opened.every((o) => o.error === undefined)).toBe(true);
    const eleventh = await stream(A2, "settings:global");
    expect(eleventh.error).toMatchObject({ statusCode: 429 });
    expect(eleventh.res.headWritten).toBe(false);

    // Closing a stream frees a slot.
    opened[0]!.req.emit("close");
    expect((await stream(A2, "settings:global")).error).toBeUndefined();
    for (const o of opened.slice(1)) o.req.emit("close");
  });
});

describe("EKP-02 room control", () => {
  const a = { ...A1, userId: "controller" };
  const b = { ...A2, userId: "second" };
  const c = { ...A1, userId: "third" };
  const other = { ...B1, userId: a.userId };
  const id = "settings:global";
  type View = { control: { revision: string; controllerUserId: string | null } };
  const read = async (auth = a, roomId = id) => (await room(auth, roomId)).res.body as View;
  const command = (auth: Auth, action: string, expectedRevision: string, targetUserId?: string, roomId = id) =>
    call("post", "/rooms/:roomId/control", auth, roomId, { action, expectedRevision, ...(targetUserId ? { targetUserId } : {}) });
  const claim = async (auth = a) => {
    const result = await command(auth, "claim", (await read(auth)).control.revision);
    expect(result.error).toBeUndefined();
    return (result.res.body as View).control;
  };
  beforeEach(async () => {
    lookup.mockReset().mockResolvedValue({ id: b.userId });
    for (const member of [a, b, c, other]) await join(member, id);
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const member of [a, b, c, other]) await leave(member, id);
  });

  it("expires an abandoned room even when another room or global presence is active", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    const start = async (roomId: string) =>
      (await join(a, roomId, { scoped: true })).res.body as View & { leaseId: string };
    const old = await start(id);
    const active = await start(id);
    const second = await start("company:co-A");
    const take = (leaseId: string) => call("post", "/rooms/:roomId/control", a, id, {
      action: "claim", expectedRevision: active.control.revision, leaseId,
    });
    expect((await take(old.leaseId)).error?.statusCode).toBe(409);
    expect((await take(active.leaseId)).error).toBeUndefined();
    vi.setSystemTime(now + 60_000);
    await heartbeat(b, {});
    await heartbeat(a, {});
    expect((await heartbeat(a, { roomId: "company:co-A", leaseId: second.leaseId })).error).toBeUndefined();
    vi.setSystemTime(now + 91_000);
    expect((await heartbeat(a, { roomId: id, leaseId: active.leaseId })).error?.statusCode).toBe(409);
    expect((await read(b)).control.controllerUserId).toBeNull();
    expect((await read(a, "company:co-A")).control).not.toBeNull();
  });

  it("binds a client to its viewer and rejects a delayed leave after rejoining", async () => {
    const owner = await claim();
    await leave(a, id);
    await join(a, id);
    const stale = await call("post", "/rooms/:roomId/leave", a, id, { expectedRevision: owner.revision });
    expect(stale.error?.statusCode).toBe(409);
    const view = await read();
    expect(view).toMatchObject({ viewerUserId: a.userId, control: { scope: "shared" } });
    expect((await call("post", "/rooms/:roomId/leave", a, id,
      { expectedRevision: view.control.revision })).error).toBeUndefined();
    expect((await command(a, "claim", (await read()).control.revision)).error?.statusCode).toBe(409);
  });

  it("has a single winner for simultaneous claims and simultaneous transfers", async () => {
    const revision = (await read()).control.revision;
    const claims = await Promise.all([command(a, "claim", revision), command(b, "claim", revision)]);
    expect(claims.filter((r) => !r.error)).toHaveLength(1);
    expect(claims.filter((r) => r.error?.statusCode === 409)).toHaveLength(1);
    const owner = claims[0].error ? b : a;
    const next = owner === a ? b : a;
    const current = (await read()).control;
    expect(current.controllerUserId).toBe(owner.userId);
    const mate = await stream(c, id);
    const outside = await stream(other, id);
    const moves = await Promise.all([
      command(owner, "transfer", current.revision, next.userId),
      command(owner, "transfer", current.revision, c.userId),
    ]);
    expect(moves.filter((r) => !r.error)).toHaveLength(1);
    expect(moves.filter((r) => r.error?.statusCode === 409)).toHaveLength(1);
    const winner = (await read()).control;
    expect(winner.controllerUserId).toBe(moves[0].error ? c.userId : next.userId);
    expect(
      events(mate.res)
        .filter((e) => e.type === "user_action")
        .map((e) => e.data.control),
    ).toEqual([winner]);
    expect(events(outside.res).filter((e) => e.type === "user_action")).toHaveLength(0);
    expect((await command(owner, "release", winner.revision)).error?.statusCode).toBe(409);
  });

  it("rejects stale revisions even when the same controller regains control", async () => {
    const original = await claim();
    expect((await command(a, "release", original.revision)).error).toBeUndefined();
    const fresh = await claim();
    expect(fresh.revision).not.toBe(original.revision);
    expect((await command(a, "transfer", original.revision, b.userId)).error?.statusCode).toBe(409);
    expect((await read()).control).toEqual(fresh);
  });

  it("rechecks membership after async lookup if the target leaves and rejoins", async () => {
    const owner = await claim();
    let finish!: (value: { id: string }) => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => {
      entered = resolve;
    });
    lookup.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
          entered();
        }),
    );
    const move = command(a, "transfer", owner.revision, b.userId);
    await pending;
    await leave(b, id);
    await join(b, id);
    finish({ id: b.userId });
    expect((await move).error?.statusCode).toBe(409);
    expect((await read()).control.controllerUserId).toBe(a.userId);
  });

  it("does not restore control on leave, rejoin, or recreation of an empty room", async () => {
    owners.company.set("isolated", a.tenantId);
    const isolated = "company:isolated";
    await join(a, isolated);
    const current = (await read(a, isolated)).control;
    const claimed = await command(a, "claim", current.revision, undefined, isolated);
    expect(claimed.error).toBeUndefined();
    await leave(a, isolated);
    expect((await read(a, isolated)).control).toBeNull();
    await join(a, isolated);
    expect((await read(a, isolated)).control.controllerUserId).toBeNull();
    expect((await command(a, "claim", current.revision, undefined, isolated)).error?.statusCode).toBe(409);
    await leave(a, isolated);
  });

  it("does not transfer to absent or revoked members or grant foreign authority", async () => {
    const owner = await claim();
    expect((await command(a, "transfer", owner.revision, "unknown")).error?.statusCode).toBe(409);
    expect((await command(other, "transfer", owner.revision, b.userId)).error?.statusCode).toBe(409);
    expect((await command(other, "claim", owner.revision, undefined, "company:co-A")).error?.statusCode).toBe(404);
    expect((await command(a, "claim", "bad")).error?.statusCode).toBe(400);
    lookup.mockResolvedValueOnce(null);
    expect((await command(a, "transfer", owner.revision, b.userId)).error?.statusCode).toBe(409);
    expect(lookup).toHaveBeenCalledWith({ where: { id: b.userId, tenantId: a.tenantId }, select: { id: true } });
    expect((await read()).control).toEqual(owner);
  });

  it("allows a fresh claim after leaving and rejoining past expiry before cleanup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const stale = await claim();
    await leave(a, id);
    vi.setSystemTime(Date.now() + 91_000);
    const joined = await join(a, id);
    const current = (joined.res.body as View).control;
    expect(current.controllerUserId).toBeNull();
    expect((await command(a, "claim", stale.revision)).error?.statusCode).toBe(409);
    expect((await command(a, "claim", current.revision)).error).toBeUndefined();
    expect((await read()).control.controllerUserId).toBe(a.userId);
  });

  it("expires a controller before a late heartbeat without evicting another tenant", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    await claim();
    const foreign = await claim(other);
    vi.setSystemTime(now + 60_000);
    await heartbeat(other, {});
    await heartbeat(b, {});
    vi.setSystemTime(now + 91_000);
    await heartbeat(a, {});
    expect((await read(b)).control.controllerUserId).toBeNull();
    expect((await read(other)).control.controllerUserId).toBe(foreign.controllerUserId);
    expect((await command(a, "claim", (await read(b)).control.revision)).error?.statusCode).toBe(409);
    await join(a, id);
    expect((await read()).control.controllerUserId).toBeNull();
  });
});
