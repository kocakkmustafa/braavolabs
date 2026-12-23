import { beforeEach, expect, it, vi } from "vitest";

// ENT-10 d: what runControlAction reports is what happened at the platform, never what happened to the audit row.
const m = vi.hoisted(() => ({ audit: vi.fn(), fetch: vi.fn(), decrypt: vi.fn(), log: vi.fn(), safe: vi.fn() }));
vi.mock("../../../lib/db", () => ({ prisma: { activityLog: { create: m.audit } }, tenantTx: vi.fn() }));
vi.mock("../../../lib/encryption", () => ({ decrypt: m.decrypt, encrypt: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { error: m.log, warn: vi.fn(), info: vi.fn() } }));
vi.mock("../../../lib/ssrf", async original => ({
  ...(await original<typeof import("../../../lib/ssrf")>()), assertSafeExternalUrl: m.safe, safeExternalFetch: m.fetch,
}));
import { runControlAction } from "../control";

const conn = { id: "conn", tenantId: "tenant", platform: "MAKE", enabled: true,
  baseUrl: "https://eu1.make.com/scenarios/42/logs", encryptedCredentials: "cipher" };
const beforeSend = vi.fn();
const act = (over: Record<string, unknown> = {}) => runControlAction({ conn, actor: "user", type: "TRIGGER", targetId: "42", beforeSend, ...over });

beforeEach(() => {
  vi.resetAllMocks();
  m.decrypt.mockReturnValue("synthetic-key");
  m.fetch.mockImplementation(async () => new Response("{}", { status: 200 }));
});

it("calls beforeSend once, after the credential and before the request", async () => {
  beforeSend.mockImplementation(async () => { expect(m.decrypt).toHaveBeenCalled(); expect(m.fetch).not.toHaveBeenCalled(); });
  expect(await act()).toMatchObject({ ok: true, detail: "Scenario run triggered" });
  expect(beforeSend).toHaveBeenCalledTimes(1);
  expect(m.fetch).toHaveBeenCalledTimes(1);
  expect(m.audit.mock.calls[0][0].data.details).toMatchObject({ ok: true });
});

it("a refused beforeSend sends nothing and is not audited as a provider failure", async () => {
  beforeSend.mockRejectedValue(new Error("Control already requested"));
  await expect(act()).rejects.toThrow("Control already requested");
  expect(m.fetch).not.toHaveBeenCalled();
  expect(m.audit).not.toHaveBeenCalled();
});

it.each([["unreadable credential", {}], ["another target", { targetId: "43" }], ["unsupported action", { type: "STOP" }]])(
  "a local refusal (%s) never reaches beforeSend", async (label, over) => {
    if (label === "unreadable credential") m.decrypt.mockImplementation(() => { throw new Error("bad tag"); });
    await expect(act(over)).rejects.toThrow();
    expect(beforeSend).not.toHaveBeenCalled();
    expect(m.fetch).not.toHaveBeenCalled();
  });

it("a refused destination (unresolvable host) never reaches beforeSend and is audited", async () => {
  m.safe.mockRejectedValue(new Error("Host could not be resolved"));
  await expect(act()).rejects.toMatchObject({ statusCode: 502 });
  expect(beforeSend).not.toHaveBeenCalled();
  expect(m.fetch).not.toHaveBeenCalled();
  expect(m.audit.mock.calls[0][0].data.details).toMatchObject({ ok: false });
});

// AJS-12: a Make address that is not https on a make.com host names no scenario, so it is refused at the target check,
// earlier than the destination check (plain http for every adapter stays covered in https-required.test.ts).
it.each(["http://eu1.make.com/scenarios/42/logs", "https://make.example.invalid/scenarios/42/logs"])(
  "a Make address %s is refused as a target before beforeSend and before any request", async baseUrl => {
    await expect(act({ conn: { ...conn, baseUrl } })).rejects.toMatchObject({ statusCode: 400, message: "Invalid control target" });
    expect(beforeSend).not.toHaveBeenCalled();
    expect(m.fetch).not.toHaveBeenCalled();
    expect(m.decrypt).not.toHaveBeenCalled();
  });

it("a lost success audit row is not a provider failure: the action is reported as done, once, and logged", async () => {
  m.audit.mockRejectedValue(new Error("db down"));
  expect(await act()).toMatchObject({ ok: true, detail: "Scenario run triggered (the activity log entry could not be saved)" });
  expect(m.fetch).toHaveBeenCalledTimes(1);
  expect(m.audit).toHaveBeenCalledTimes(1);
  expect(m.log.mock.calls[0][0]).toMatchObject({ connectionId: "conn", type: "TRIGGER", targetId: "42", ok: true });
  expect(JSON.stringify(m.log.mock.calls)).not.toContain("synthetic-key");
});

it("a provider failure stays the provider's failure when its audit row is lost too", async () => {
  m.fetch.mockResolvedValue(new Response("{}", { status: 500 }));
  m.audit.mockRejectedValue(new Error("db down"));
  await expect(act()).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/^TRIGGER failed: (?!db down)/) });
  expect(m.audit).toHaveBeenCalledTimes(1);
});
