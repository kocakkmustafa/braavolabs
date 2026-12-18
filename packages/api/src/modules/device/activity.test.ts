import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { recordInteraction } from "./activity";
import { diagnosticPush, notifyUser, notifyTenantUsers, type NotifyKind } from "../../services/push";

const m = vi.hoisted(() => ({
  login: vi.fn(), prefs: vi.fn(), eval: vi.fn(), get: vi.fn(), set: vi.fn(), devices: vi.fn(), deliver: vi.fn(), fetch: vi.fn(),
}));
vi.mock("../../lib/db", () => ({ prisma: {
  user: { findMany: async () => [{ id: "u" }] },
  pushSession: { findFirst: m.login }, notificationPref: { findUnique: m.prefs },
} }));
vi.mock("../../lib/redis", () => ({ redis: { eval: m.eval, get: m.get, set: m.set } }));
vi.mock("../../lib/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("../../lib/pushOwnership", () => ({ currentPushDevices: m.devices, withCurrentPushDelivery: m.deliver }));

const actor = { userId: "u", tenantId: "t", pushSessionId: "sid", role: "OWNER" };
const sessionId = "sess_" + "a".repeat(36);
const row = { sessionId, tenantId: "t", userId: "u", surface: "desktop", status: "active",
  createdAt: new Date(0).toISOString(), sequence: { events: 0, commands: 0 } };
const event = () => ({ sessionId, foreground: true, interactedAt: Date.now() });
const send = (kind: NotifyKind) => notifyUser("u", kind, { title: "x", body: "y", data: { kind } });
const target = { ...actor, id: "a", pushToken: "synthetic" };

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", m.fetch);
  vi.stubEnv("DESKTOP_NOTIFICATION_ACTIVITY", "true");
  vi.stubEnv("NOTIFICATION_TEST_SEND", "true");
  let stored: string | null = null;
  m.get.mockImplementation(async key => key.startsWith("relay:sess:ended:") ? null : key.startsWith("relay:") ? JSON.stringify(row) : stored);
  m.eval.mockImplementation(async (_script, _n, _key, _time, value) => { stored = value; return 1; });
  m.set.mockImplementation(async (_, value) => { stored = value; return "OK"; });
  m.login.mockResolvedValue({ expiresAt: new Date(Date.now() + 60000) });
  m.prefs.mockResolvedValue({ runs: true, drafts: true, approvals: true, risks: true, suppressWhenDesktopActive: true });
  m.devices.mockResolvedValue([target, { ...target, id: "b", pushSessionId: "other" }]);
  m.deliver.mockImplementation(async (devices, callback) => callback(devices));
  m.fetch.mockResolvedValue({ ok: true, json: async () => ({ data: [{ status: "ok", id: "ticket" }] }) });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

it("requires an interaction, rechecks ownership and exempts decisions", async () => {
  await send("draft");
  expect(await recordInteraction(actor, event())).toBe(true);
  await send("run"); await send("company");
  await notifyTenantUsers("t", "draft", { title: "x", body: "y", data: { kind: "draft" } });
  expect(m.fetch).toHaveBeenCalledTimes(1);
  expect(m.login).toHaveBeenCalledWith({ where: { id: "sid", userId: "u", tenantId: "t" }, select: { expiresAt: true } });
  await send("approval"); await send("risk");
  m.prefs.mockResolvedValue({ runs: true, suppressWhenDesktopActive: false });
  await send("run");
  expect(m.fetch).toHaveBeenCalledTimes(4);
});
it.each([{ userId: "other" }, { tenantId: "other" }, { status: "ended" }, { surface: "cli" }])("ignores %j", async change => {
  expect(await recordInteraction(actor, event())).toBe(true);
  m.get.mockResolvedValueOnce(m.eval.mock.calls[0][4]).mockResolvedValueOnce(JSON.stringify({ ...row, ...change }));
  await send("run");
  expect(m.fetch).toHaveBeenCalledTimes(1);
});
it("fails open on expiry, retirement or unavailable activity", async () => {
  vi.useFakeTimers();
  expect(await recordInteraction(actor, { ...event(), interactedAt: Date.now() - 6000 })).toBe(false);
  expect(await recordInteraction(actor, event())).toBe(true);
  m.login.mockResolvedValueOnce(null);
  await send("run");
  m.get.mockRejectedValueOnce(new Error());
  await send("run");
  vi.advanceTimersByTime(30000);
  await send("run");
  expect(m.fetch).toHaveBeenCalledTimes(3);
});
it("sends one fixed test only to the locked login and reports ticket acceptance", async () => {
  expect(await diagnosticPush(actor)).toBe("accepted");
  expect(m.deliver).toHaveBeenCalledWith([target], expect.any(Function));
  expect(JSON.parse(m.fetch.mock.calls[0][1].body)).toEqual([{ to: "synthetic", title: "Braavolabs",
    body: "Test notification", sound: "default", channelId: "default" }]);
  m.fetch.mockResolvedValueOnce({ ok: false });
  expect(await diagnosticPush(actor)).toBe("unconfirmed");
});
it("never falls back to another device or retries a limited test", async () => {
  m.set.mockResolvedValueOnce(null);
  expect(await diagnosticPush(actor)).toBe("limited");
  expect(await diagnosticPush({ ...actor, pushSessionId: "missing" })).toBe("unavailable");
  m.deliver.mockImplementationOnce(async (_, cb) => cb([]));
  expect(await diagnosticPush(actor)).toBe("unconfirmed");
  vi.stubEnv("NOTIFICATION_TEST_SEND", "false");
  expect(await diagnosticPush(actor)).toBe("unavailable");
  expect(m.fetch).not.toHaveBeenCalled();
});
it("drops activity on blur", async () => {
  await recordInteraction(actor, { ...event(), foreground: false });
  await send("run");
  expect(m.fetch).toHaveBeenCalledTimes(1);
});

it("delivers normally if the host ended or blur raced verification", async () => {
  await recordInteraction(actor, event());
  const stored = m.eval.mock.calls[0][4];
  for (const end of ["ended", null]) {
    m.get.mockResolvedValueOnce(stored).mockResolvedValueOnce(JSON.stringify(row)).mockResolvedValueOnce(end);
    if (!end) m.get.mockResolvedValueOnce(null);
    await send("run");
  }
  expect(m.fetch).toHaveBeenCalledTimes(2);
});
it("bounds a stalled presence lookup", async () => {
  vi.useFakeTimers();
  m.get.mockReturnValueOnce(new Promise(() => {}));
  const pending = send("run");
  await vi.advanceTimersByTimeAsync(501);
  await pending;
  expect(m.fetch).toHaveBeenCalledOnce();
});
