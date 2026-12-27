// EK1-04 b: the conversation routes and the cascade `conversationId` exist only
// while WORK_SESSIONS and RUN_RECEIPT_USAGE are ON; OFF, both cascade bodies parse as before.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ cascade: vi.fn(), selected: vi.fn(), open: vi.fn(), close: vi.fn(), usage: vi.fn(), bind: vi.fn() }));
vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../research.service", () => ({ startResearch: vi.fn(), startCompare: vi.fn() }));
vi.mock("../../../services/compare-options", () => ({ listCompareSelectionOptions: vi.fn() }));
vi.mock("../../../services/team-model-policy", () => ({ withTeamActor: (_a: unknown, _c: unknown, fn: () => unknown) => fn() }));
vi.mock("../cascade.service", () => ({ runTenantCascade: m.cascade, runTenantSelectedCascade: m.selected }));
vi.mock("../conversation-usage", async (orig) => ({
  ...(await orig<typeof import("../conversation-usage")>()),
  openConversation: m.open, closeConversation: m.close, readConversationUsage: m.usage, bindConversation: m.bind,
}));
import { researchRouter } from "../research.router";

const ID = "6b1c8a52-1e6f-4f3e-9a51-2a8f0c1d2e3f";
const auth = { userId: "user-a", tenantId: "tenant-a" };

async function call(method: "get" | "post", path: string, body: unknown = {}) {
  const layer = (researchRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method]).route;
  const res: any = { statusCode: 200, set: vi.fn(), status: vi.fn(function (this: any, c: number) { this.statusCode = c; return this; }), json: vi.fn() };
  let error: any;
  const params = path.includes(":id") ? { id: ID } : {};
  for (const h of layer.stack) {
    let advanced = false;
    await h.handle({ path, body, params, auth, query: {} }, res, (e?: unknown) => { advanced = true; error = e; });
    if (error || !advanced) break;
  }
  return { res, error };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.cascade.mockResolvedValue({ answer: "a" }); m.selected.mockResolvedValue({ answer: "a" });
  m.open.mockResolvedValue({ id: ID }); m.close.mockResolvedValue({ id: ID, closed: true });
  m.usage.mockResolvedValue({ status: "unknown" }); m.bind.mockResolvedValue({ recorder: true });
});
afterEach(() => vi.unstubAllEnvs());

const selection = { provider: "ANTHROPIC", model: "claude-sonnet-5-5" };

describe("flags OFF", () => {
  it("conversation routes answer 404 and touch nothing", async () => {
    for (const [method, path] of [["post", "/conversations"], ["post", "/conversations/:id/close"], ["get", "/conversations/:id/usage"]] as const) {
      const { error } = await call(method, path);
      expect(error).toMatchObject({ statusCode: 404 });
    }
    expect(m.open).not.toHaveBeenCalled(); expect(m.close).not.toHaveBeenCalled(); expect(m.usage).not.toHaveBeenCalled();
  });

  it("cascade bodies parse as before: legacy drops the key, selected rejects it", async () => {
    vi.stubEnv("WORK_SESSIONS", "true"); // one flag alone is not enough
    const legacy = await call("post", "/cascade", { prompt: "q", conversationId: "not-a-uuid" });
    expect(legacy.error).toBeUndefined();
    expect(m.cascade.mock.calls[0][2]).not.toHaveProperty("calls");
    const selected = await call("post", "/cascade/selected", { prompt: "q", selection, conversationId: ID });
    expect(selected.error).toBeDefined(); expect(m.selected).not.toHaveBeenCalled();
    expect(m.bind).not.toHaveBeenCalled();
  });
});

describe("flags ON", () => {
  beforeEach(() => { vi.stubEnv("WORK_SESSIONS", "true"); vi.stubEnv("RUN_RECEIPT_USAGE", "true"); });

  it("opens, closes and reads only through the authenticated actor", async () => {
    expect((await call("post", "/conversations")).res.statusCode).toBe(201);
    expect(m.open).toHaveBeenCalledWith(auth);
    expect((await call("post", "/conversations", { owner: "x" })).error).toBeDefined();
    await call("post", "/conversations/:id/close"); expect(m.close).toHaveBeenCalledWith(auth, ID);
    await call("get", "/conversations/:id/usage"); expect(m.usage).toHaveBeenCalledWith(auth, ID);
    m.usage.mockResolvedValueOnce(null);
    expect((await call("get", "/conversations/:id/usage")).error).toMatchObject({ statusCode: 404 });
  });

  it("binds the cascade to the conversation; without an id nothing is recorded", async () => {
    await call("post", "/cascade/selected", { prompt: "q", selection, conversationId: ID });
    expect(m.bind).toHaveBeenCalledWith(auth, ID);
    expect(m.selected.mock.calls[0][3]).toMatchObject({ calls: { recorder: true } });
    await call("post", "/cascade", { prompt: "q" });
    expect(m.cascade.mock.calls[0][2]).not.toHaveProperty("calls");
    expect((await call("post", "/cascade", { prompt: "q", conversationId: "nope" })).error).toBeDefined();
  });

  it("a refused binding stops the request before any provider work", async () => {
    m.bind.mockRejectedValueOnce(Object.assign(new Error("Conversation is closed"), { statusCode: 409 }));
    expect((await call("post", "/cascade", { prompt: "q", conversationId: ID })).error).toMatchObject({ statusCode: 409 });
    expect(m.cascade).not.toHaveBeenCalled();
  });
});
