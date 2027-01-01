/** Actual rendering/prefs/batching; the ownership adapter and provider are local stubs. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ user: { findMany: vi.fn() }, notificationPref: { findUnique: vi.fn() } }));
const ownership = vi.hoisted(() => ({ currentDevices: vi.fn(), withDelivery: vi.fn() }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock("../lib/db", () => ({ prisma: db }));
vi.mock("../lib/logger", () => ({ logger: log }));
vi.mock("../lib/pushOwnership", () => ({ currentPushDevices: ownership.currentDevices, withCurrentPushDelivery: ownership.withDelivery }));
const counted = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../lib/hosted-usage", () => ({ countNotificationAttempts: counted }));
import { notifyTenantUsers, notifyUser, type NotifyPayload } from "./push";
import type { PushDevice } from "../lib/pushOwnership";
import { NOTIFICATION_LOCALES } from "../lib/notificationLocale";
import { notificationText } from "../lib/notificationCopy";

const fetchStub = vi.fn();
const payload: NotifyPayload = { title: "Legacy title", body: "User/model text <raw> {toolName}", data: { kind: "approval", id: "raw-id" }, badge: 2, localized: { title: "push.agentInputTitle" } };
const device = (id: string, locale: string): PushDevice => ({ id, pushToken: `synthetic-${id}`, locale, userId: "owner-A", pushSessionId: `session-${id}`, pushRevision: 7, pushTokenHash: `hash-${id}` });
let currentDevices: PushDevice[];
let deadFromDeliveries: PushDevice[][];
const messagesAt = (index = 0) => JSON.parse(fetchStub.mock.calls[index][1].body);

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetchStub);
  fetchStub.mockResolvedValue({ json: async () => ({ data: [] }) });
  db.notificationPref.findUnique.mockResolvedValue(null);
  currentDevices = NOTIFICATION_LOCALES.map(locale => device(locale, locale));
  ownership.currentDevices.mockResolvedValue(currentDevices);
  deadFromDeliveries = [];
  ownership.withDelivery.mockImplementation(async (snapshots: PushDevice[], send: (live: PushDevice[]) => Promise<PushDevice[]>) => {
    // Actual authority revalidation and conditional deletion are adapter tests;
    // these tests inspect the exact snapshots dispatch returns for pruning.
    deadFromDeliveries.push(await send(snapshots));
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("per-device push rendering", () => {
  it("localizes all 14 titles on one account while leaving user/model content and routing literal", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await notifyUser("owner-A", "approval", payload);
    expect(ownership.currentDevices).toHaveBeenCalledExactlyOnceWith("owner-A");
    expect(ownership.withDelivery).toHaveBeenCalledExactlyOnceWith(currentDevices, expect.any(Function));
    const messages = messagesAt();
    expect(messages).toHaveLength(14);
    for (const [index, locale] of NOTIFICATION_LOCALES.entries()) {
      expect(messages[index]).toEqual({ to: `synthetic-${locale}`, sound: "default", title: notificationText(locale, "push.agentInputTitle"), body: payload.body, data: { ...payload.data, v: 1 }, badge: 2, priority: "high", channelId: "approvals" });
    }
    expect(fetchStub).toHaveBeenCalledExactlyOnceWith("https://exp.host/--/api/v2/push/send", expect.objectContaining({ method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", "Accept-Encoding": "gzip, deflate" }, signal: expect.any(AbortSignal) }));
    expect(timeout).toHaveBeenCalledExactlyOnceWith(5000);
    expect(deadFromDeliveries).toEqual([[]]);
  });

  it("OTO-02: a quiet push has no sound, no wake and ordinary priority, in the language of the device", async () => {
    vi.stubEnv("LOCK_STATUS_WAKE", "true");
    ownership.currentDevices.mockResolvedValue([device("a", "tr")]);
    await notifyUser("owner-A", "approval", { title: "t", body: "b", quiet: true, data: { kind: "approval", id: "a1" },
      localized: { title: "push.waitingTitle", body: "push.waitingBody", parameters: { count: 3 } } });
    vi.unstubAllEnvs();
    expect(messagesAt()).toEqual([{ to: "synthetic-a", title: "Onaylar sizi bekliyor", body: "Kararınızı bekleyen onay sayısı: 3",
      data: { kind: "approval", id: "a1", v: 1 }, priority: "default", channelId: "approvals" }]);
  });

  it("carries the reply category only for a run's question that names its id", async () => {
    ownership.currentDevices.mockResolvedValue([device("a", "en")]);
    await notifyUser("owner-A", "approval", { ...payload, data: { kind: "run", id: "r1", question: "q1" } });
    await notifyUser("owner-A", "approval", { ...payload, data: { kind: "run", id: "r1" } });
    await notifyUser("owner-A", "approval", { ...payload, data: { kind: "approval", id: "a1", question: "q1" } });
    expect(messagesAt(0)[0]).toMatchObject({ categoryId: "braavo.question", data: { v: 1, kind: "run", id: "r1", question: "q1" } });
    for (const i of [1, 2]) expect(messagesAt(i)[0]).not.toHaveProperty("categoryId");
  });

  it("wakes the app for an approval only, and only with the literal switch (MOB-11)", async () => {
    ownership.currentDevices.mockResolvedValue([device("a", "en")]);
    const wakes = async (value: string, kind: "approval" | "risk") => {
      vi.stubEnv("LOCK_STATUS_WAKE", value);
      await notifyUser("owner-A", kind, { ...payload, data: { kind, id: "raw-id" } });
      return messagesAt(fetchStub.mock.calls.length - 1)[0]._contentAvailable;
    };
    try {
      expect(await wakes("true", "approval")).toBe(true);
      expect(await wakes("true", "risk")).toBeUndefined();
      for (const value of ["", "false", "1", "TRUE"]) expect(await wakes(value, "approval")).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
  });

  it("localizes authored body framing but preserves technical identifiers and English fallback", async () => {
    ownership.currentDevices.mockResolvedValue([device("a", "ar"), device("b", "zh-Hant")]);
    await notifyUser("owner-A", "approval", { ...payload, localized: { title: "push.toolApprovalTitle", body: "push.toolApprovalBody", parameters: { toolName: "technical.raw_tool" } } });
    const messages = messagesAt();
    expect(messages[0].body).toBe(notificationText("ar", "push.toolApprovalBody", { toolName: "technical.raw_tool" }));
    expect(messages[1].title).toBe(notificationText("en", "push.toolApprovalTitle"));
    expect(messages[1].body).toContain("technical.raw_tool");
  });

  it("renders only the devices supplied by the locked ownership recheck", async () => {
    const snapshots = [device("stale", "tr"), device("live", "ar")];
    ownership.currentDevices.mockResolvedValue(snapshots);
    ownership.withDelivery.mockImplementation(async (received, send) => {
      expect(received).toEqual(snapshots);
      deadFromDeliveries.push(await send([snapshots[1]!]));
    });
    await notifyUser("owner-A", "approval", payload);
    expect(messagesAt()).toEqual([expect.objectContaining({ to: "synthetic-live", title: notificationText("ar", "push.agentInputTitle") })]);
    expect(deadFromDeliveries).toEqual([[]]);
  });

  it("counts the destinations that were handed over, also when the request fails, and none that were not (EK4-06)", async () => {
    await notifyUser("owner-A", "approval", payload);
    expect(counted).toHaveBeenLastCalledWith(currentDevices.map(() => "owner-A"));
    fetchStub.mockRejectedValueOnce(new Error("offline"));
    await notifyUser("owner-A", "approval", payload);
    expect(counted).toHaveBeenCalledTimes(2);
    expect(counted).toHaveBeenLastCalledWith(currentDevices.map(() => "owner-A"));
    ownership.withDelivery.mockResolvedValue(undefined); // no live device
    await notifyUser("owner-A", "approval", payload);
    expect(counted).toHaveBeenLastCalledWith([]);
  });

  it("does not contact the provider when the ownership adapter finds no live device", async () => {
    ownership.withDelivery.mockResolvedValue(undefined);
    await notifyUser("owner-A", "approval", payload);
    expect(ownership.withDelivery).toHaveBeenCalledOnce();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("retains legacy literal payloads when enabled and omits an absent badge", async () => {
    db.notificationPref.findUnique.mockResolvedValue({ drafts: true });
    await notifyUser("owner-A", "draft", { ...payload, badge: undefined, localized: undefined, data: { kind: "draft" } });
    const message = messagesAt()[0];
    expect(message.title).toBe(payload.title);
    expect(message.body).toBe(payload.body);
    expect(message.channelId).toBe("default");
    expect(message.priority).toBe("default");
    expect(message).not.toHaveProperty("badge");
  });

  it.each(["draft", "run", "company"] as const)("keeps default %s notifications disabled before fetching devices", async kind => {
    await notifyUser("owner-A", kind, { ...payload, data: { kind } });
    expect(ownership.currentDevices).not.toHaveBeenCalled();
    expect(ownership.withDelivery).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("honors explicit opt-outs and company opt-in through runs", async () => {
    db.notificationPref.findUnique.mockResolvedValue({ approvals: false, risks: false, runs: true, drafts: false });
    await notifyUser("owner-A", "approval", payload);
    await notifyUser("owner-A", "risk", { ...payload, data: { kind: "risk" } });
    expect(ownership.currentDevices).not.toHaveBeenCalled();
    await notifyUser("owner-A", "company", { ...payload, data: { kind: "company" } });
    expect(ownership.currentDevices).toHaveBeenCalledExactlyOnceWith("owner-A");
    expect(messagesAt()[0]).toMatchObject({ channelId: "default", priority: "default" });
  });

  it("gives the full question and its reply field only to the people named for it", async () => {
    db.user.findMany.mockResolvedValue([{ id: "owner-A" }, { id: "member-B" }]);
    ownership.currentDevices.mockResolvedValueOnce([device("one", "tr")]).mockResolvedValueOnce([device("two", "tr")]);
    await notifyTenantUsers("tenant-A", "approval", { ...payload, body: "Short", data: { kind: "run", id: "run-1" } },
      { userIds: ["owner-A"], body: "The whole question", link: { question: "q1" } });
    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(messagesAt(0)).toHaveLength(1);
    expect(messagesAt(0)[0]).toMatchObject({ body: "The whole question", categoryId: "braavo.question" });
    expect(messagesAt(1)).toHaveLength(1);
    expect(messagesAt(1)[0].body).toBe("Short");
    expect(messagesAt(1)[0]).not.toHaveProperty("categoryId");
    expect(JSON.stringify(messagesAt(1))).not.toContain("q1");
  });

  it("keeps tenant enumeration, default risks and bounded 100-message delivery calls", async () => {
    db.user.findMany.mockResolvedValue([{ id: "owner-A" }, { id: "owner-B" }]);
    const devices = Array.from({ length: 101 }, (_, i) => device(`id-${i}`, "tr"));
    ownership.currentDevices.mockResolvedValueOnce(devices.slice(0, 100)).mockResolvedValueOnce(devices.slice(100));
    fetchStub.mockResolvedValueOnce({ json: async () => ({ data: [{ status: "error", details: { error: "DeviceNotRegistered" } }] }) });
    await notifyTenantUsers("tenant-A", "risk", { ...payload, data: { kind: "risk" } });
    expect(db.user.findMany).toHaveBeenCalledExactlyOnceWith({ where: { tenantId: "tenant-A" }, select: { id: true } });
    expect(ownership.currentDevices.mock.calls).toEqual([["owner-A"], ["owner-B"]]);
    expect(ownership.withDelivery.mock.calls.map(call => call[0].length)).toEqual([100, 1]);
    expect(fetchStub.mock.calls.map((_call, i) => messagesAt(i).length)).toEqual([100, 1]);
    expect(messagesAt()[0]).toMatchObject({ priority: "high", channelId: "risks", title: notificationText("tr", "push.agentInputTitle") });
    expect(deadFromDeliveries).toEqual([[devices[0]], []]);
    expect(deadFromDeliveries[0]![0]).toBe(devices[0]);
  });

  it("returns exact dead session/revision snapshots indexed against the rechecked live list", async () => {
    const snapshots = [device("stale", "en"), device("first-live", "tr"), device("second-live", "ar")];
    ownership.currentDevices.mockResolvedValue(snapshots);
    ownership.withDelivery.mockImplementation(async (_received, send) => {
      deadFromDeliveries.push(await send([snapshots[2]!, snapshots[1]!]));
    });
    fetchStub.mockResolvedValue({ json: async () => ({ data: [
      { status: "error", details: { error: "DeviceNotRegistered" } },
      { status: "error", details: { error: "MessageTooBig" } },
      { status: "error", details: { error: "DeviceNotRegistered" } },
    ] }) });
    await notifyUser("owner-A", "approval", payload);
    expect(messagesAt().map((message: { to: string }) => message.to)).toEqual(["synthetic-second-live", "synthetic-first-live"]);
    expect(deadFromDeliveries).toEqual([[snapshots[2]]]);
    expect(deadFromDeliveries[0]![0]).toBe(snapshots[2]);
    expect(deadFromDeliveries[0]![0]).toMatchObject({ pushSessionId: "session-second-live", pushRevision: 7, userId: "owner-A" });
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deviceId: "first-live" }), "Expo push ticket reported error");
  });

  it("does not prune on top-level provider errors", async () => {
    const errors = [{ code: "SYNTHETIC", message: "Synthetic provider error" }];
    fetchStub.mockResolvedValue({ json: async () => ({ errors, data: [{ status: "error", details: { error: "DeviceNotRegistered" } }] }) });
    await notifyUser("owner-A", "approval", payload);
    expect(deadFromDeliveries).toEqual([[]]);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith({ errors }, "Expo push API returned top-level errors");
  });

  it("treats an unreadable response as having no dead-device evidence", async () => {
    fetchStub.mockResolvedValue({ json: async () => { throw new Error("synthetic invalid JSON"); } });
    await expect(notifyUser("owner-A", "approval", payload)).resolves.toBeUndefined();
    expect(deadFromDeliveries).toEqual([[]]);
  });

  it("skips delivery when no users or no eligible devices exist", async () => {
    db.user.findMany.mockResolvedValue([]);
    await notifyTenantUsers("tenant-A", "approval", payload);
    expect(ownership.currentDevices).not.toHaveBeenCalled();
    ownership.currentDevices.mockResolvedValue([]);
    await notifyUser("owner-A", "approval", payload);
    expect(ownership.withDelivery).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("keeps outbound failures nonfatal without returning false pruning evidence", async () => {
    fetchStub.mockRejectedValue(new Error("synthetic network failure"));
    await expect(notifyUser("owner-A", "approval", payload)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(deadFromDeliveries).toEqual([]);
  });
});
