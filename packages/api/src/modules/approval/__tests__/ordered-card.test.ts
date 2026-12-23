import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ tenantTx: vi.fn(), findFirst: vi.fn() }));
vi.mock("../../../lib/db", () => ({ tenantTx: db.tenantTx, prisma: { approval: { findFirst: db.findFirst } } }));
import { cardScope, readOrderedCard, requireOrderedCard } from "../ordered-card";
import { orderedRead, overtaken } from "../ordered-verdict";

const revision = "a".repeat(64);
const list = ["mcp-ask.v1", "agent", "company", "step", "install", revision];
const metadata = (scope: unknown = JSON.stringify(list), toolName: unknown = "mcp_files_read") => ({ toolName, mcpAskScope: scope });
const card = (meta: unknown) => ({ id: "card", runId: "run", metadata: meta });
const conflict = () => Object.assign(new Error("conflict"), { code: "P2010", meta: { code: "40001" } });
const actor = () => ({ tenantId: "tenant", userId: randomUUID() });

beforeEach(() => {
  vi.stubEnv("ORDERED_RULES_READ", "true");
  vi.stubEnv("MCP_AUTHORITY_READ", "true");
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.resetAllMocks(); });
/** Runs the pauses between the attempts without waiting for them. */
async function settle<T>(work: Promise<T>) {
  const seen = work.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
  await vi.runAllTimersAsync();
  return seen;
}

describe("EK2-03 the scope of a connector card", () => {
  it("reads what the executor stamped", () => {
    expect(cardScope(metadata())).toEqual({
      agentId: "agent", companyId: "company", installationId: "install", toolName: "mcp_files_read", authorizationRevision: revision,
    });
  });
  it("tells another card from an unreadable one", () => {
    for (const other of [null, undefined, "text", [], {}, { toolName: "publish_post" }]) expect(cardScope(other)).toBeUndefined();
    for (const bad of [null, 7, "", "{", "null", "{}", "[]", JSON.stringify(["mcp-ask.v2", ...list.slice(1)]),
      JSON.stringify(list.slice(0, 5)), JSON.stringify([list[0], 1, ...list.slice(2)])]) {
      expect(cardScope(metadata(bad)), String(bad)).toBeNull();
    }
    expect(cardScope(metadata(undefined, 5))).toBeNull();
  });
});

describe("EK2-03 the rules before an approval", () => {
  it("switched off, or for another card, reads nothing", async () => {
    await requireOrderedCard("tenant", card({ toolName: "publish_post" }));
    vi.stubEnv("ORDERED_RULES_READ", "false");
    for (const meta of [metadata(), metadata("{"), null]) await requireOrderedCard("tenant", card(meta));
    expect((await settle(readOrderedCard(actor(), "card"))).error).toMatchObject({ statusCode: 404 });
    vi.stubEnv("ORDERED_RULES_READ", "true");
    vi.stubEnv("MCP_AUTHORITY_READ", "false");
    expect((await settle(readOrderedCard(actor(), "card"))).error).toMatchObject({ statusCode: 404 });
    expect(db.tenantTx).not.toHaveBeenCalled();
    expect(db.findFirst).not.toHaveBeenCalled();
  });
  it("an unreadable scope is refused, never taken for another card", async () => {
    expect((await settle(requireOrderedCard("tenant", card(metadata("{"))))).error)
      .toMatchObject({ statusCode: 403, code: "ORDERED_RULES_REFUSED" });
    db.findFirst.mockResolvedValue(card(metadata("{")));
    expect((await settle(readOrderedCard(actor(), "card"))).value).toMatchObject({ state: "changed", effect: "deny" });
  });
  it("a refusal, a reading overtaken every time and a broken database are three answers", async () => {
    db.tenantTx.mockResolvedValue({ effect: "deny" });
    expect((await settle(requireOrderedCard("tenant", card(metadata())))).error)
      .toMatchObject({ statusCode: 403, code: "ORDERED_RULES_REFUSED" });
    db.tenantTx.mockImplementation(async () => { throw conflict(); });
    expect((await settle(requireOrderedCard("tenant", card(metadata())))).error)
      .toMatchObject({ statusCode: 503, code: "ORDERED_RULES_BUSY" });
    db.findFirst.mockResolvedValue(card(metadata()));
    expect((await settle(readOrderedCard(actor(), "card"))).error).toMatchObject({ statusCode: 409 });
    const broken = new Error("down");
    db.tenantTx.mockImplementation(async () => { throw broken; });
    expect((await settle(requireOrderedCard("tenant", card(metadata())))).error).toBe(broken);
  });
});

describe("EK2-03 a reading overtaken by an edit", () => {
  it("starts again and answers from the last attempt", async () => {
    db.tenantTx.mockImplementationOnce(async () => { throw conflict(); })
      .mockImplementationOnce(async () => { throw Object.assign(new Error("conflict"), { code: "P2034" }); })
      .mockResolvedValue("fresh");
    expect((await settle(orderedRead(async () => "fresh"))).value).toBe("fresh");
    expect(db.tenantTx).toHaveBeenCalledTimes(3);
  });
  it("gives up after eight attempts, and at once on any other error", async () => {
    db.tenantTx.mockImplementation(async () => { throw conflict(); });
    expect(overtaken((await settle(orderedRead(async () => 1))).error)).toBe(true);
    expect(db.tenantTx).toHaveBeenCalledTimes(8);
    db.tenantTx.mockClear();
    db.tenantTx.mockImplementation(async () => { throw Object.assign(new Error("denied"), { code: "P2010", meta: { code: "42501" } }); });
    expect((await settle(orderedRead(async () => 1))).error).toMatchObject({ code: "P2010" });
    expect(db.tenantTx).toHaveBeenCalledTimes(1);
  });
});
