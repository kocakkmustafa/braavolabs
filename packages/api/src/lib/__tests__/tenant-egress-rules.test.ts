/**
 * BRA-504 / ONY-09: a destination the tenant's owner approved, read by the
 * guard with EGRESS_RULES_ENFORCE on. The table is a stand-in here (the real
 * one: __tests__/db/egress-rules.db.test.ts); DNS and sockets are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const { lookup, request, findMany } = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn(), findMany: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("node:https", () => ({ request }));
vi.mock("node:http", () => ({ request: () => { throw new Error("plain http socket"); } }));
vi.mock("../logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("../db", () => ({ prisma: { tenantEgressRule: { findMany } } }));

import { guardFetch, installEgressGuard } from "../egress-guard";
import { isDeniedBeforeSend } from "../egress-rules";
import { safeExternalFetch } from "../ssrf";
import { currentTenantId, runWithoutTenant, runWithTenant } from "../tenant-context";
import { tenantDestinationAllowed, type TenantEgressPurpose } from "../tenant-egress-rules";
import { runWithToolCallContext } from "../tool-call-context";

type Row = { tenantId: string; purpose: TenantEgressPurpose; origin: string; pathPrefix: string; methods: string[]; revokedAt: Date | null };
const rule = (over: Partial<Row> = {}): Row => ({
  tenantId: "t1", purpose: "llm", origin: "https://llm.example", pathPrefix: "/v1", methods: ["GET", "POST"], revokedAt: null, ...over,
});
let rows: Row[] = [];
let boundTo: Array<string | undefined> = [];
let sent: Array<Record<string, any>> = [];
let replies: Array<{ status: number; headers?: Record<string, string> }> = [];

beforeEach(() => {
  vi.stubEnv("EGRESS_RULES_ENFORCE", "true");
  rows = [rule()];
  boundTo = [];
  sent = [];
  replies = [];
  findMany.mockReset().mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
    boundTo.push(currentTenantId());
    return rows.filter(r => Object.entries(where).every(([k, v]) => r[k as keyof Row] === v));
  });
  lookup.mockReset().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  request.mockReset().mockImplementation((options, callback) => {
    const req = new EventEmitter() as EventEmitter & { end: (b?: unknown) => void; destroy: () => void };
    req.destroy = () => undefined;
    req.end = body => {
      sent.push({ ...options, body });
      const r = replies.shift() ?? { status: 200 };
      const message = new EventEmitter() as EventEmitter & Record<string, any>;
      Object.assign(message, { rawHeaders: Object.entries(r.headers ?? {}).flat(), statusCode: r.status, statusMessage: "", destroy: () => undefined });
      callback(message);
      queueMicrotask(() => message.emit("end"));
    };
    return req;
  });
});
afterEach(() => { vi.unstubAllEnvs(); });

const llm = { purpose: "llm", tenantId: "t1" } as const;
const send = (url = "https://llm.example/v1/chat", scope: Parameters<typeof tenantDestinationAllowed>[0] | undefined = llm, method = "POST") =>
  safeExternalFetch(url, { method }, { tenantEgress: scope });
const refusal = (p: Promise<unknown>) => p.then(() => { throw new Error("was sent"); }, (e: unknown) => e as Error);

describe("which approval counts", () => {
  it("lets an approved destination out, pinned to the validated address", async () => {
    expect((await send()).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(boundTo).toEqual(["t1", "t1"]);
  });

  it.each([
    ["another tenant's", { tenantId: "t2" }], ["another purpose's", { purpose: "voice" as const }],
    ["a removed", { revokedAt: new Date() }], ["another method's", { methods: ["GET"] }],
    ["another host's", { origin: "https://other.example" }], ["a sibling path's", { pathPrefix: "/v1/chatter" }],
  ])("ignores %s approval", async (_name, over) => {
    rows = [rule(over)];
    const err = await refusal(send());
    expect(err.message).toBe("Destination denied by egress rules");
    expect(isDeniedBeforeSend(err)).toBe(true);
    expect(sent).toEqual([]);
  });

  it("matches a path on a segment boundary, and / covers the host", async () => {
    await refusal(send("https://llm.example/v1beta/chat"));
    rows = [rule({ pathPrefix: "/" })];
    expect((await send("https://llm.example/v1beta/chat")).status).toBe(200);
  });

  it.each(["http://llm.example/v1/x", "https://llm.example:8443/v1/x", "https://u:p@llm.example/v1/x", "https://llm.example/v1/%2e%2e/x", "https://llm.example/v1/..%2fx"])(
    "refuses %s whatever is approved", async url => {
      rows = [rule({ pathPrefix: "/" })];
      await refusal(send(url));
      expect(sent).toEqual([]);
    });

  it("a call without a purpose never uses an approval", async () => {
    await refusal(safeExternalFetch("https://llm.example/v1/chat", { method: "POST" }));
    expect(findMany).not.toHaveBeenCalled();
  });

  it("OFF: never reads the table", async () => {
    vi.stubEnv("EGRESS_RULES_ENFORCE", "false");
    expect((await send("https://anything.example/x")).status).toBe(200);
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("whose approval counts", () => {
  const noId = { purpose: "llm" } as const;
  it("takes the bound tenant, or the tenant of the running tool call in a worker", async () => {
    expect((await runWithTenant("t1", () => send(undefined, noId))).status).toBe(200);
    await runWithTenant("t2", () => refusal(send(undefined, noId)));
    const tool = { tenantId: "t1", companyId: "c1" };
    expect((await runWithoutTenant("worker:test", () => runWithToolCallContext(tool, () => send(undefined, noId)))).status).toBe(200);
  });
  it("refuses without a tenant and when the sources disagree, without a read", async () => {
    await refusal(send(undefined, noId));
    await runWithTenant("t2", () => refusal(send()));
    await runWithTenant("t2", () => runWithToolCallContext({ tenantId: "t1", companyId: "c1" }, () => refusal(send(undefined, noId))));
    expect(findMany).not.toHaveBeenCalled();
  });
  it("refuses when the table cannot be read", async () => {
    findMany.mockRejectedValue(new Error("relation does not exist"));
    expect(isDeniedBeforeSend(await refusal(send()))).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("an approval never weakens the address and redirect checks", () => {
  it.each(["127.0.0.1", "10.0.0.5", "169.254.169.254"])("refuses a name that resolves to %s, even where the caller allows local", async address => {
    lookup.mockResolvedValue([{ address, family: 4 }]);
    await refusal(safeExternalFetch("https://llm.example/v1/x", { method: "POST" }, { tenantEgress: llm, allowLoopback: true, allowPrivateNetworks: true }));
    expect(sent).toEqual([]);
  });
  it("counts a removal at once, also one made during the DNS lookup", async () => {
    await send();
    rows[0]!.revokedAt = new Date();
    await refusal(send());
    rows = [rule()];
    lookup.mockImplementation(async () => { rows[0]!.revokedAt = new Date(); return [{ address: "93.184.216.34", family: 4 }]; });
    expect(isDeniedBeforeSend(await refusal(send()))).toBe(true);
    expect(sent).toHaveLength(1);
  });
  it("checks each redirect hop, and does not call that refusal unsent", async () => {
    replies = [{ status: 307, headers: { location: "https://llm.example/v1/next" } }, { status: 200 }];
    expect((await send("https://llm.example/v1/a", llm, "GET")).status).toBe(200);
    replies = [{ status: 307, headers: { location: "https://llm.example/other" } }];
    const err = await refusal(send("https://llm.example/v1/a", llm, "GET"));
    expect(err.message).toBe("Destination denied by egress rules");
    expect(isDeniedBeforeSend(err)).toBe(false);
    expect(sent).toHaveLength(3);
  });
});

describe("the integration adapters (global fetch, HubSpot SDK)", () => {
  const original = vi.fn();
  const guarded = guardFetch(original as never);
  beforeEach(() => { rows = [rule({ purpose: "integration", origin: "https://api.github.com", pathPrefix: "/repos" })]; original.mockReset(); });

  it("sends an approved request through the pinned transport, with its body", async () => {
    const url = "https://api.github.com/repos/o/r/issues";
    const res = await runWithTenant("t1", () => guarded(url, { method: "POST", body: JSON.stringify({ title: "x" }), headers: { "x-a": "1" } }));
    expect(res.status).toBe(200);
    expect(original).not.toHaveBeenCalled();
    expect(Buffer.from(sent[0]!.body as Uint8Array).toString()).toBe('{"title":"x"}');
    // GitHub answers 403 without a User-Agent; the pinned transport adds none by itself.
    expect(new Headers(sent[0]!.headers as Record<string, string>).get("user-agent")).toBe("node");
    expect(new Headers(sent[0]!.headers as Record<string, string>).get("x-a")).toBe("1");
    await runWithTenant("t2", () => refusal(guarded(url, { method: "POST" })));
    await refusal(guarded(url));
    expect(sent).toHaveLength(1);
    const { signal } = new AbortController();
    await runWithTenant("t1", () => guarded(url, { method: "POST", signal }));
    expect(sent[1]!.signal).toBe(signal); // the caller's own: it still ends the answer while that is read
  });
  it("follows no redirect and opens no private address", async () => {
    replies = [{ status: 302, headers: { location: "https://api.github.com/repos/x" } }];
    await runWithTenant("t1", () => refusal(guarded("https://api.github.com/repos/o")));
    lookup.mockResolvedValue([{ address: "10.0.0.1", family: 4 }]);
    await runWithTenant("t1", () => refusal(guarded("https://api.github.com/repos/o")));
    expect(sent).toHaveLength(1);
  });
  it("publishes the same check for the HubSpot SDK", async () => {
    const real = globalThis.fetch;
    try { installEgressGuard(); } finally { globalThis.fetch = real; }
    const check = (globalThis as unknown as Record<symbol, (u: string, m: string) => Promise<void>>)[Symbol.for("braavo.egressGuard.tenantCheck")]!;
    const hub = "https://api.hubapi.com/crm/v3/objects/contacts";
    rows = [rule({ purpose: "integration", origin: "https://api.hubapi.com", pathPrefix: "/crm" })];
    await expect(runWithTenant("t1", () => check(hub, "POST"))).resolves.toBeUndefined();
    expect((await runWithTenant("t2", () => refusal(check(hub, "POST")))).name).toBe("EgressDeniedError");
    vi.stubEnv("EGRESS_RULES_ENFORCE", "false");
    await expect(check("https://x.example/", "POST")).resolves.toBeUndefined();
  });
});
