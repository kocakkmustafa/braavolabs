import { afterEach, beforeEach, expect, it, vi } from "vitest";

// MOB-11: the push of a paired approval wakes the phone's lock screen only with the literal switch, and carries nothing
// but the id of the approval. Database, device lookup and network are made up.
const made = vi.hoisted(() => ({ prefs: vi.fn(), claim: vi.fn(async () => true),
  device: { userId: "owner-A", pushToken: "synthetic-device", locale: "en" }, approval: "p16_synthetic" }));
vi.mock("../db", () => ({ prisma: { notificationPref: { findUnique: made.prefs } } }));
vi.mock("../hosted-usage", () => ({ countNotificationAttempts: vi.fn(async () => {}) }));
vi.mock("../paired-outbox", () => ({ pairedOutbox: () => ({ claimAndEnqueue: made.claim }) }));
vi.mock("../../modules/device-pairing/destination", () => ({
  configureDestinationChallenge: vi.fn(),
  withPairedPushTarget: async (_: unknown, id: string, send: (device: unknown, data: unknown) => Promise<boolean>) =>
    send(made.device, { kind: "approval", id }),
}));

import { notificationText } from "../notificationCopy";
import { pairedSender } from "../paired-sender";

const post = vi.fn();
const sent = () => post.mock.calls.map(call => JSON.parse(call[1].body)[0]);
const claim = () => {
  const source = pairedSender((async (action: (tx: object) => unknown) => action({})) as never);
  return source.transaction(tx => source.claimAndEnqueue(tx, { approvalId: made.approval } as never, {} as never));
};

beforeEach(() => {
  vi.stubEnv("PAIRED_PRIVATE_PUSH", "true");
  made.prefs.mockResolvedValue(null);
  made.claim.mockResolvedValue(true);
  post.mockReset().mockResolvedValue({ ok: true, json: async () => ({ data: [{ status: "ok", id: "ticket" }] }) });
  vi.stubGlobal("fetch", post);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it.each([["true", true], ["", undefined], ["false", undefined], ["1", undefined], ["TRUE", undefined]])(
  "with LOCK_STATUS_WAKE=%j the wake field is %j", async (value, wake) => {
    vi.stubEnv("LOCK_STATUS_WAKE", value);
    expect(await claim()).toBe(true);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]._contentAvailable).toBe(wake);
    expect("_contentAvailable" in sent()[0]).toBe(wake === true);
  });

it("the push names the approval by its id only, with the fixed title", async () => {
  vi.stubEnv("LOCK_STATUS_WAKE", "true");
  await claim();
  const { data, ...message } = sent()[0];
  expect(message).toEqual({ to: "synthetic-device", priority: "high", ttl: 0, channelId: "approvals", sound: "default",
    title: notificationText("en", "push.toolApprovalTitle"), _contentAvailable: true });
  expect(data).toEqual({ v: 1, kind: "approval", id: made.approval });
});

it.each<[string, () => void]>([
  ["the person has approvals switched off", () => { made.prefs.mockResolvedValue({ approvals: false }); }],
  ["the claim was somebody else's", () => { made.claim.mockResolvedValue(false); }],
  ["the paired push is off", () => { vi.stubEnv("PAIRED_PRIVATE_PUSH", "false"); }],
])("sends nothing when %s", async (_, change) => {
  vi.stubEnv("LOCK_STATUS_WAKE", "true");
  change();
  if (process.env.PAIRED_PRIVATE_PUSH === "true") await claim();
  else expect(pairedSender((() => {}) as never)).not.toHaveProperty("transaction");
  expect(post).not.toHaveBeenCalled();
});
