import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ENT-10 d: what runControlAction reports is what happened at the platform, never what happened to the audit row.
const m = vi.hoisted(() => ({ audit: vi.fn(), fetch: vi.fn(), decrypt: vi.fn(), log: vi.fn(), safe: vi.fn() }));
vi.mock("../../../lib/db", () => ({ prisma: { activityLog: { create: m.audit } }, tenantTx: vi.fn() }));
vi.mock("../../../lib/encryption", () => ({ decrypt: m.decrypt, encrypt: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { error: m.log, warn: vi.fn(), info: vi.fn() } }));
vi.mock("../../../lib/ssrf", async original => ({
  ...(await original<typeof import("../../../lib/ssrf")>()), assertSafeExternalUrl: m.safe, safeExternalFetch: m.fetch,
}));
import { controlFailureOf, runControlAction } from "../control";
import { makeAdapter } from "../adapters/make";
import { controlFailure } from "../adapters/types";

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
  await expect(act()).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/^No clear answer from the platform for TRIGGER \(Make run returned 500\)/) });
  expect(m.audit).toHaveBeenCalledTimes(1);
});

// ENT-10: what a failed request says about the action. Only a clear refusal by the platform is "failed".
it.each([
  ["400", new Response("{}", { status: 400 }), "REFUSED"], ["401", new Response("{}", { status: 401 }), "REFUSED"],
  ["404", new Response("{}", { status: 404 }), "REFUSED"], ["429", new Response("{}", { status: 429 }), "REFUSED"],
  ["408", new Response("{}", { status: 408 }), "UNKNOWN"], ["424", new Response("{}", { status: 424 }), "UNKNOWN"],
  ["500", new Response("{}", { status: 500 }), "UNKNOWN"], ["504", new Response("{}", { status: 504 }), "UNKNOWN"],
  ["an odd redirect", new Response(null, { status: 304 }), "UNKNOWN"],
  ["a time-out", new DOMException("This operation was aborted", "AbortError"), "UNKNOWN"],
  ["a lost connection", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), "UNKNOWN"],
  ["a closed port", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), "NOT_REACHED"],
])("%s is reported as %3$s and sent once", async (_label, answer, outcome) => {
  if (answer instanceof Response) m.fetch.mockResolvedValue(answer);
  else m.fetch.mockRejectedValue(answer);
  const err = await act().catch((e: unknown) => e);
  expect(controlFailureOf(err)).toBe(outcome);
  expect((err as Error).message).toMatch(outcome === "UNKNOWN" ? /^No clear answer .* It may have run; check the platform/ : /^TRIGGER failed: /);
  expect(m.fetch).toHaveBeenCalledTimes(1);
  expect(m.audit.mock.calls[0][0].data.details).toMatchObject({ ok: false, outcome });
});

it("a refused connection after a followed redirect is unknown: the first request had arrived", async () => {
  const { safeExternalFetch } = await vi.importActual<typeof import("../../../lib/ssrf")>("../../../lib/ssrf");
  const { controlFailure } = await vi.importActual<typeof import("../adapters/types")>("../adapters/types");
  const send = async (redirect: boolean) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(307, { Location: "/again", Connection: "close" }).end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/start`;
    if (redirect) server.once("request", () => server.close());
    else await new Promise(resolve => server.close(resolve));
    return safeExternalFetch(url, { method: "POST" }, { allowLoopback: true, freshSocket: true }).then(() => null, (err: unknown) => err);
  };
  const [first, later] = [await send(false), await send(true)];
  expect([first, later]).toEqual([expect.objectContaining({ code: "ECONNREFUSED" }), expect.objectContaining({ code: "ECONNREFUSED" })]);
  expect(controlFailure(first)).toBe("NOT_REACHED");
  expect(controlFailure(later)).toBe("UNKNOWN");
});

it("a name that no longer resolves was not reached; after a redirect it is unknown", async () => {
  const { safeExternalFetch } = await vi.importActual<typeof import("../../../lib/ssrf")>("../../../lib/ssrf");
  const { failedAfterSend } = await vi.importActual<typeof import("../../../lib/egress-rules")>("../../../lib/egress-rules");
  const err = await safeExternalFetch("https://ent10.invalid/start", { method: "POST" }, {}).catch((e: unknown) => e);
  expect(err).toMatchObject({ message: "Hostname does not resolve" });
  expect(controlFailure(err)).toBe("NOT_REACHED");
  expect(controlFailure(failedAfterSend(err))).toBe("UNKNOWN");
});

it.each([400, 404, 422, 500])("a webhook that answers %i may have done its work: unknown", async status => {
  const { genericAdapter } = await import("../adapters/generic");
  const { controlFailure } = await import("../adapters/types");
  m.fetch.mockResolvedValueOnce(new Response("{}", { status }));
  const err = await genericAdapter.triggerWorkflow!({ baseUrl: "", apiKey: "" }, "https://hooks.example.com/x").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect(controlFailure(err)).toBe("UNKNOWN");
});

describe("MAKE_RUN_AUTHORITY", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(["PAUSE", "RESUME"])("OFF: %s stays a direct control without a permit", async type => {
    expect(await act({ type, beforeSend: undefined })).toMatchObject({ ok: true });
    expect(m.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["PAUSE", "RESUME"])("ON: %s without an approval, or with one that gives no permit, sends nothing", async type => {
    vi.stubEnv("MAKE_RUN_AUTHORITY", "true");
    await expect(act({ type, beforeSend: undefined })).rejects.toMatchObject({ statusCode: 403 });
    expect(m.decrypt).not.toHaveBeenCalled();
    beforeSend.mockResolvedValue({});
    await expect(act({ type })).rejects.toMatchObject({ statusCode: 403 });
    expect(m.fetch).not.toHaveBeenCalled();
  });

  it("ON: TRIGGER keeps its own bound approval", async () => {
    vi.stubEnv("MAKE_RUN_AUTHORITY", "true");
    expect(await act()).toMatchObject({ ok: true });
  });

  it.each([[{ scenario: { id: 42, isActive: false } }, true], [{ scenario: { id: 42, isActive: true } }, false], [{}, false], ["not json", false]])(
    "ON: a stop answered with %j counts as done: %s", async (body, done) => {
      vi.stubEnv("MAKE_RUN_AUTHORITY", "true");
      m.fetch.mockResolvedValue(new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 }));
      const sent = makeAdapter.setActive!({ baseUrl: conn.baseUrl, apiKey: randomUUID() }, "42", false);
      if (done) await expect(sent).resolves.toMatchObject({ ok: true });
      else expect(controlFailure(await sent.catch((e: unknown) => e))).toBe("UNKNOWN");
    });
});
