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
  baseUrl: "https://make.example.invalid/scenarios/42/logs", encryptedCredentials: "cipher" };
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

it.each([["unresolvable host", {}], ["plain http", { conn: { ...conn, baseUrl: "http://make.example.invalid/scenarios/42/logs" } }]])(
  "a refused destination (%s) never reaches beforeSend and is audited", async (label, over) => {
    if (label === "unresolvable host") m.safe.mockRejectedValue(new Error("Host could not be resolved"));
    await expect(act(over)).rejects.toMatchObject({ statusCode: 502 });
    expect(beforeSend).not.toHaveBeenCalled();
    expect(m.fetch).not.toHaveBeenCalled();
    expect(m.audit.mock.calls[0][0].data.details).toMatchObject({ ok: false });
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
