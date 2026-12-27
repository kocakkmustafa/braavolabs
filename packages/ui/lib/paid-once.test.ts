import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  state: { revision: 1, tenantId: "fixture-tenant", token: "old", refreshToken: "refresh-old" },
  fetch: vi.fn(),
}));
vi.mock("./store", () => ({
  captureAuthSession: () => ({ ...fixture.state }),
  isAuthSessionCurrent: () => true,
  refreshAuthSession: (_owner: unknown, token: string) => { fixture.state.token = token; return true; },
  useAppStore: { getState: () => ({ clearAuth: vi.fn() }) },
}));
import { api } from "./api";
import { classifyFailure } from "./localized-error";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const answer = (status: number, body: unknown, replayed = false) => new Response(JSON.stringify(body), { status, headers: replayed ? { "Idempotency-Replayed": "true" } : {} });
const once = () => fixture.fetch.mock.calls.filter(([url]) => !String(url).endsWith("/auth/refresh")).map(([url]) => new URL(String(url)).searchParams.get("once"));
const draft = (text: string) => api.composeAgentDraft(fixture.state.token, "c1", text);

beforeEach(() => { vi.useFakeTimers(); fixture.fetch.mockReset(); fixture.state.token = "old"; vi.stubGlobal("fetch", fixture.fetch); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("one press is paid once", () => {
  it("every request of the web app that costs money carries an id; others carry none", async () => {
    fixture.fetch.mockImplementation(async () => answer(200, { id: "s", status: "PENDING" }));
    const t = "old";
    for (const start of [
      () => api.startSelectedCompare(t, { companyId: "c", query: "q", selections: [] } as never),
      () => api.buildCompany(t, "a shop"), () => api.buildAnswer(t, "s", "yes"), () => api.triggerRun(t, "p", {}),
      () => api.explainRun(t, "r"), () => api.createPipelineFromNL(t, "c", "d"), () => api.composeAgentDraft(t, "c", "d"),
      () => api.nlEditPreview(t, "c", "a", "shorter"),
    ]) await start();
    expect(once()).toHaveLength(8);
    for (const id of once()) expect(id).toMatch(UUID);
    expect(new Set(once()).size).toBe(8);
    fixture.fetch.mockClear();
    await api.listAgents(t, "c");
    expect(once()).toEqual([null]);
  });

  it("an answer ends the press: the same content pressed again is a new one", async () => {
    fixture.fetch.mockResolvedValueOnce(answer(200, {})).mockResolvedValueOnce(answer(429, { error: "Too many" })).mockResolvedValueOnce(answer(200, {}));
    await draft("same");
    await expect(draft("same")).rejects.toMatchObject({ status: 429 });
    await draft("same");
    expect(new Set(once()).size).toBe(3);
  });

  it.each([
    ["the connection broke", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a page of a proxy came back", async () => new Response("<html>", { status: 502 })],
  ])("%s: the next press asks for the same work, other content does not", async (name, lost) => {
    fixture.fetch.mockImplementationOnce(lost).mockImplementation(async () => answer(200, {}));
    await expect(draft(name)).rejects.toThrow();
    await draft(name + "!");
    await draft(name);
    const [first, other, again] = once();
    expect(again).toBe(first);
    expect(other).not.toBe(first);
    await draft(name);
    expect(once()[3]).not.toBe(first);
  });

  it("after a lost answer a refusal from before the work keeps the id, the first answer or its end gives it up", async () => {
    fixture.fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(answer(429, { error: "Too many requests" })).mockResolvedValueOnce(answer(422, { error: "No" }, true)).mockResolvedValueOnce(answer(200, {}));
    for (let i = 0; i < 3; i++) await expect(draft("kept")).rejects.toThrow();
    await draft("kept");
    const [a, b, c, d] = once();
    expect([b, c]).toEqual([a, a]);
    expect(d).not.toBe(a);
  });

  it("a press that never arrived: the refusal the server wrote down for the next one ends the id, so a yes to the cost is a new request", async () => {
    const asked = new Response(JSON.stringify({ error: "Approve the cost", code: "cost-consent-required" }), { status: 409, headers: { "Idempotency-Replayed": "false" } });
    fixture.fetch.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(asked).mockImplementation(async () => answer(200, {}));
    await expect(draft("unsent")).rejects.toThrow();
    await expect(draft("unsent")).rejects.toMatchObject({ status: 409 });
    await draft("unsent");
    const [first, again, next] = once();
    expect(again).toBe(first);
    expect(next).not.toBe(first);
  });

  it.each([408, 499])("a proxy that gave up waiting (%i) is no answer", async status => {
    fixture.fetch.mockResolvedValueOnce(answer(status, {})).mockImplementation(async () => answer(200, {}));
    await expect(draft("unsent")).rejects.toThrow();
    await draft("unsent");
    expect(new Set(once()).size).toBe(1);
  });

  it("a start whose answer was lost after the yes to its cost limit: pressed again, it is the same start", async () => {
    fixture.fetch.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(answer(200, { id: "run" }, true));
    await expect(api.triggerRun("old", "p", {}, { quoteId: "q", upperBoundUsd: null })).rejects.toThrow();
    await expect(api.triggerRun("old", "p", {})).resolves.toEqual({ id: "run" });
    expect(new Set(once()).size).toBe(1);
  });

  it("still running: asked again with the same id until the answer is there", async () => {
    fixture.fetch.mockResolvedValueOnce(answer(409, { error: "Still running", code: "REQUEST_RUNNING" })).mockResolvedValueOnce(answer(200, { name: "ready" }));
    const pending = draft("long");
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toEqual({ name: "ready" });
    expect(new Set(once()).size).toBe(1);
  });

  it("a refreshed sign-in repeats the request with the same id", async () => {
    fixture.fetch.mockResolvedValueOnce(answer(401, {})).mockResolvedValueOnce(answer(200, { token: "new", refreshToken: "r", tenant: { id: "fixture-tenant" } })).mockResolvedValueOnce(answer(200, {}));
    await draft("signed");
    expect(once()).toHaveLength(2);
    expect(new Set(once()).size).toBe(1);
  });

  it("done and no longer held: said so, and the next press is a new one", async () => {
    fixture.fetch.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(answer(409, { error: "x", code: "REQUEST_RESULT_GONE" })).mockResolvedValueOnce(answer(200, {}));
    await expect(draft("gone")).rejects.toThrow();
    const error = await draft("gone").catch(e => e);
    expect(classifyFailure(error)).toBe("paidBefore");
    await draft("gone");
    expect(once()[2]).not.toBe(once()[0]);
  });

  it("a lost press is forgotten after a quarter of an hour", async () => {
    fixture.fetch.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(answer(200, {}));
    await expect(draft("old")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    await draft("old");
    expect(once()[1]).not.toBe(once()[0]);
  });
});
