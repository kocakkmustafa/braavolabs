/**
 * BRA-504 / ONY-09 — the other outbound clients, credential-free discovery and
 * OAuth refresh/revoke are bound to the same egress rule source, fail closed
 * under EGRESS_RULES_ENFORCE (default OFF). Mocked transports only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dns.lookup }));
const https = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ request: https.request }));
const http = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:http", () => ({ request: http.request }));
vi.mock("../logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { EgressDeniedError, assertEgressAllowed, egressGuardInstalled, guardFetch, installEgressGuard } from "../egress-guard";
import { defineServiceEgressRule, egressRulesEnforced, guardedDestinationAllowed, isDeniedBeforeSend, serviceEgressRuleFor, serviceEgressRules } from "../egress-rules";
import { safeExternalFetch, SsrfError } from "../ssrf";

const saved = process.env.EGRESS_RULES_ENFORCE;
beforeEach(() => { delete process.env.EGRESS_RULES_ENFORCE; });
afterEach(() => {
  if (saved === undefined) delete process.env.EGRESS_RULES_ENFORCE; else process.env.EGRESS_RULES_ENFORCE = saved;
  dns.lookup.mockReset();
  https.request.mockReset();
  http.request.mockReset();
});

function mockHttps(responses: Array<{ status: number; headers?: Record<string, string>; body?: string }>) {
  const seen: Array<Record<string, any>> = [];
  const queue = [...responses];
  https.request.mockImplementation((options, callback) => {
    const request = new EventEmitter() as EventEmitter & { end: (b?: unknown) => void; destroy: () => void };
    request.destroy = vi.fn();
    request.end = () => {
      seen.push(options);
      const r = queue.shift();
      if (!r) throw new Error("no response configured");
      const message = new EventEmitter() as EventEmitter & Record<string, any>;
      message.rawHeaders = Object.entries(r.headers ?? {}).flatMap(([k, v]) => [k, v]);
      message.statusCode = r.status;
      message.statusMessage = "TEST";
      message.destroy = vi.fn();
      callback(message);
      queueMicrotask(() => {
        if (r.body !== undefined) message.emit("data", Buffer.from(r.body));
        message.emit("end");
      });
    };
    return request;
  });
  return seen;
}

describe("service egress rules", () => {
  it("are frozen, canonical HTTPS origins with clean path prefixes and no live proof", () => {
    const rules = serviceEgressRules();
    expect(Object.isFrozen(rules)).toBe(true);
    expect(new Set(rules.map(r => r.providerProof))).toEqual(new Set(["none"]));
    for (const r of rules) {
      expect(Object.isFrozen(r)).toBe(true);
      expect(new URL(r.origin).origin).toBe(r.origin);
      expect(r.origin.startsWith("https://")).toBe(true);
    }
    expect(new Set(rules.map(r => r.purpose))).toEqual(
      new Set(["llm", "research", "sso", "voice", "media", "messaging", "push", "email", "billing"]));
  });

  it("rejects malformed rules at load", () => {
    const ok = { id: "x", purpose: "llm" as const, origin: "https://a.example", pathPrefix: "/v1", methods: ["POST" as const], providerProof: "none" as const };
    expect(defineServiceEgressRule(ok).id).toBe("x");
    for (const bad of [
      { origin: "http://a.example" }, { origin: "https://a.example:8443" }, { origin: "https://a.example/" },
      { pathPrefix: "v1" }, { pathPrefix: "/" }, { pathPrefix: "/v1/" }, { pathPrefix: "/v1?x" },
      { pathPrefix: "/a/../v1" }, { pathPrefix: "/a%2fb" }, { methods: [] },
    ]) {
      expect(() => defineServiceEgressRule({ ...ok, ...bad } as never)).toThrow(/Invalid service egress rule/);
    }
  });

  it("match origin, path prefix on a segment boundary and method", () => {
    expect(serviceEgressRuleFor("https://api.openai.com/v1/chat/completions", "POST")?.id).toBe("llm.openai");
    expect(serviceEgressRuleFor("https://api.search.brave.com/res/v1/web/search?q=x", "GET")?.id).toBe("research.brave");
    expect(serviceEgressRuleFor(new URL("https://generativelanguage.googleapis.com/v1beta/models/g:generateContent"), "post")?.id).toBe("llm.gemini");
    expect(serviceEgressRuleFor("https://api.github.com/user/emails", "GET")?.id).toBe("sso.github.user");
    expect(serviceEgressRuleFor("https://appleid.apple.com/auth/keys", "GET")?.id).toBe("sso.apple.keys");
    expect(serviceEgressRuleFor("https://API.OpenAI.com./v1/chat", "POST")).toBeUndefined();
    expect(serviceEgressRuleFor("https://API.OpenAI.com/v1/chat", "POST")?.id).toBe("llm.openai");
    expect(serviceEgressRuleFor("https://api.openai.com:443/v1/chat", "POST")?.id).toBe("llm.openai");
    for (const [url, method] of [
      ["https://api.openai.com/v1x/chat", "POST"],
      ["https://api.openai.com/v2/chat", "POST"],
      ["http://api.openai.com/v1/chat", "POST"],
      ["https://api.openai.com:8443/v1/chat", "POST"],
      ["https://u:p@api.openai.com/v1/chat", "POST"],
      ["https://api.openai.com.evil.example/v1/chat", "POST"],
      ["https://api.openai.com/v1/..%2Fadmin", "POST"],
      ["https://api.openai.com/v1/%2e%2e/admin", "POST"],
      ["https://api.stripe.com/v1/charges/../customers", "POST"],
      ["https://api.stripe.com/v1/./customers", "POST"],
      ["https://api.openai.com/v1\\..\\admin", "POST"],
      ["https://api.tavily.com/search", "GET"],
      ["https://api.github.com/users/x", "GET"],
      ["https://api.githubcopilot.com/mcp/", "POST"],
      ["not a url", "GET"],
      [undefined, "GET"],
      ["https://api.openai.com/v1/chat", undefined],
    ] as const) {
      expect(serviceEgressRuleFor(url, method), `${String(url)} ${String(method)}`).toBeUndefined();
    }
  });

  it("guardedDestinationAllowed keeps exact rules exact and adds service rules", () => {
    expect(guardedDestinationAllowed("https://api.githubcopilot.com/mcp/", "POST")).toBe(true);
    expect(guardedDestinationAllowed("https://api.githubcopilot.com/mcp/x", "POST")).toBe(false);
    expect(guardedDestinationAllowed("https://api.anthropic.com/v1/messages", "POST")).toBe(true);
    expect(guardedDestinationAllowed("https://tenant-sso.example/token", "POST")).toBe(false);
    expect(guardedDestinationAllowed("https://api.anthropic.com/v1/messages", 1)).toBe(false);
  });

  it("enforcement is OFF unless the flag is exactly true", () => {
    expect(egressRulesEnforced()).toBe(false);
    for (const v of ["1", "TRUE", "yes", ""]) {
      process.env.EGRESS_RULES_ENFORCE = v;
      expect(egressRulesEnforced()).toBe(false);
    }
    process.env.EGRESS_RULES_ENFORCE = "true";
    expect(egressRulesEnforced()).toBe(true);
  });
});

describe("global fetch guard", () => {
  it("passes every call through unchanged while the flag is OFF", async () => {
    const inner = vi.fn(async () => new Response("ok"));
    const guarded = guardFetch(inner as unknown as typeof fetch);
    const init = { method: "POST", redirect: "follow" as const };
    await guarded("https://anywhere.example/x", init);
    expect(inner).toHaveBeenCalledWith("https://anywhere.example/x", init);
  });

  it("refuses an unruled destination before any call and forbids redirects on a rule match", async () => {
    process.env.EGRESS_RULES_ENFORCE = "true";
    const inner = vi.fn(async (_req: Request) => new Response("ok"));
    const guarded = guardFetch(inner as unknown as typeof fetch);
    for (const [input, init] of [
      ["https://tenant-adapter.example/hook", { method: "POST" }],
      ["http://api.tavily.com/search", { method: "POST" }],
      ["data:text/plain,hi", undefined],
      ["not a url", undefined],
      [new Request("https://api.tavily.com/search", { method: "GET" }), undefined],
      ["https://api.tavily.com/search", undefined],
      // init wins over the Request, exactly as fetch would send it.
      [new Request("https://api.tavily.com/search", { method: "POST" }), { method: "GET" }],
      ["https://api.airtable.com/v0/base/table", { method: "GET" }],
    ] as const) {
      await expect(guarded(input as never, init as never)).rejects.toThrow();
    }
    expect(inner).not.toHaveBeenCalled();
    await guarded("https://api.tavily.com/search", { method: "POST", redirect: "follow", body: "{}" });
    const sent = inner.mock.calls[0]![0];
    expect(sent).toBeInstanceOf(Request);
    expect([sent.url, sent.method, sent.redirect, await sent.text()])
      .toEqual(["https://api.tavily.com/search", "POST", "error", "{}"]);
    await guarded(new Request("https://api.vapi.ai/call", { method: "GET" }), { method: "POST" });
    const second = inner.mock.calls[1]![0];
    expect([second.url, second.method, second.redirect]).toEqual(["https://api.vapi.ai/call", "POST", "error"]);
    await expect(guarded("https://api.tavily.com/search", { method: "post" } as never)).resolves.toBeInstanceOf(Response);
  });

  it("hands the caller's own signal on, and nothing else of what the caller gave: the request that leaves is the checked one", async () => {
    process.env.EGRESS_RULES_ENFORCE = "true";
    const inner = vi.fn(async (_req: Request, _init?: RequestInit) => new Response("ok"));
    const guarded = guardFetch(inner as unknown as typeof fetch);
    const url = "https://api.tavily.com/search";
    const { signal } = new AbortController();
    const asked = new Request(url, { method: "POST", signal: new AbortController().signal });
    await guarded(url, { method: "POST", redirect: "follow", body: "{}", headers: { "x-a": "1" }, signal });
    await guarded(asked);
    await guarded(asked, { signal });
    await guarded(asked, { signal: null });
    await guarded(url, { method: "POST" });
    expect(inner.mock.calls.map(([, init]) => init)).toEqual([{ signal }, { signal: asked.signal }, { signal }, { signal: null }, { signal: undefined }]);
    expect([0, 1, 2].map((i) => inner.mock.calls[i]![1]!.signal === [signal, asked.signal, signal][i])).toEqual([true, true, true]);
    const leaves = new Request(...inner.mock.calls[0]!);
    expect([leaves.url, leaves.method, leaves.redirect, leaves.headers.get("x-a"), await leaves.text()]).toEqual([url, "POST", "error", "1", "{}"]);
  });

  it("assertEgressAllowed is a no-op OFF and fail-closed ON", () => {
    expect(() => assertEgressAllowed("https://x.example/")).not.toThrow();
    process.env.EGRESS_RULES_ENFORCE = "true";
    expect(() => assertEgressAllowed("https://x.example/")).toThrow(EgressDeniedError);
    expect(() => assertEgressAllowed("https://api.sendgrid.com/v3/mail/send", { method: "POST" })).not.toThrow();
  });

  it("installs once and is idempotent", () => {
    const original = globalThis.fetch;
    try {
      installEgressGuard();
      const first = globalThis.fetch;
      installEgressGuard();
      expect(globalThis.fetch).toBe(first);
      expect(egressGuardInstalled()).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("safeExternalFetch under the rule source (discovery, OAuth refresh/revoke, SSO, adapters)", () => {
  it("is unchanged while the flag is OFF", async () => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    mockHttps([{ status: 200, body: "{}" }]);
    const res = await safeExternalFetch("https://tenant-idp.example/token", { method: "POST" });
    expect(res.status).toBe(200);
  });

  it("refuses an unruled destination before DNS or any socket when ON", async () => {
    process.env.EGRESS_RULES_ENFORCE = "true";
    for (const url of ["https://tenant-idp.example/token", "https://connector.example/oauth/revoke", "https://mcp.example/mcp"]) {
      await expect(safeExternalFetch(url, { method: "POST" })).rejects.toThrow(SsrfError);
    }
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(https.request).not.toHaveBeenCalled();
  });

  it("lets a rule destination through and refuses a redirect hop off the rules", async () => {
    process.env.EGRESS_RULES_ENFORCE = "true";
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const seen = mockHttps([
      { status: 200, body: "{}" },
      { status: 307, headers: { location: "/v1/models/next" } },
      { status: 200, body: "{}" },
      { status: 307, headers: { location: "/v2/elsewhere" } },
    ]);
    expect((await safeExternalFetch("https://api.openai.com/v1/models", { method: "GET" })).status).toBe(200);
    expect((await safeExternalFetch("https://api.openai.com/v1/models", { method: "GET" })).status).toBe(200);
    await expect(safeExternalFetch("https://api.openai.com/v1/models", { method: "GET" }))
      .rejects.toThrow(/denied by egress rules/);
    expect(seen).toHaveLength(4);
  });

  it("keeps the exact MCP rule working through safeExternalFetch", async () => {
    process.env.EGRESS_RULES_ENFORCE = "true";
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    mockHttps([{ status: 200, body: "{}" }]);
    const res = await safeExternalFetch("https://api.githubcopilot.com/mcp/", { method: "POST" });
    expect(res.status).toBe(200);
  });

  it("does not bind a request that must resolve locally (local models)", async () => {
    process.env.EGRESS_RULES_ENFORCE = "true";
    dns.lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    http.request.mockImplementation(() => { throw new Error("socket reached"); });
    await expect(safeExternalFetch("http://localhost:11434/api/tags", {}, { allowLoopback: true, requireLocalDestination: true }))
      .rejects.toThrow("socket reached");
    // Without the local requirement the same destination is bound and refused.
    await expect(safeExternalFetch("http://localhost:11434/api/tags", {}, { allowLoopback: true }))
      .rejects.toThrow(/denied by egress rules/);
  });
});

describe("ONY-09 d: evidence that nothing left, and the check for the integrations SDKs", () => {
  const caught = (p: Promise<unknown>) => p.then(() => undefined, err => err as unknown);

  it("marks only a refusal thrown before the first request", async () => {
    process.env.EGRESS_RULES_ENFORCE = "true";
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const entry = await caught(safeExternalFetch("https://llm.example/v1", { method: "POST" }));
    expect(isDeniedBeforeSend(entry)).toBe(true);
    expect(isDeniedBeforeSend(await caught(guardFetch(vi.fn())("https://llm.example/v1")))).toBe(true);
    const seen = mockHttps([{ status: 307, headers: { location: "/v2/elsewhere" } }]);
    const hop = await caught(safeExternalFetch("https://api.openai.com/v1/models", { method: "POST" }));
    expect(seen).toHaveLength(1);
    expect((hop as Error).message).toBe((entry as Error).message);
    expect(isDeniedBeforeSend(hop)).toBe(false);
    for (const other of [undefined, null, "x", new SsrfError("Destination denied by egress rules")]) {
      expect(isDeniedBeforeSend(other)).toBe(false);
    }
  });

  it("publishes the rule check: the Stripe calls pass, everything else is refused", () => {
    const original = globalThis.fetch;
    try { installEgressGuard(); } finally { globalThis.fetch = original; }
    const check = (globalThis as unknown as Record<symbol, (url: string, method: string) => void>)[Symbol.for("braavo.egressGuard.check")]!;
    const stripe = "https://api.stripe.com:443/v1";
    expect(() => check("https://x.example/", "GET")).not.toThrow(); // OFF
    process.env.EGRESS_RULES_ENFORCE = "true";
    for (const [url, method] of [
      [`${stripe}/customers`, "POST"], [`${stripe}/customers/cus_1`, "GET"], [`${stripe}/subscriptions`, "POST"],
      [`${stripe}/subscriptions/sub_1`, "GET"], [`${stripe}/subscriptions/sub_1`, "POST"],
      [`${stripe}/subscription_items/si_1/usage_records`, "POST"],
      [`${stripe}/subscription_items/si_1/usage_record_summaries?limit=1`, "GET"],
      [`${stripe}/billing_portal/sessions`, "POST"], [`${stripe}/checkout/sessions`, "POST"],
      [`${stripe}/subscriptions/sub_1`, "DELETE"], [`${stripe}/checkout/sessions?customer=cus_1`, "GET"], [`${stripe}/checkout/sessions/cs_1/expire`, "POST"],
    ] as const) expect(() => check(url, method), url).not.toThrow();
    for (const [url, method] of [
      [`${stripe}/refunds`, "POST"], [`${stripe}/payouts`, "POST"], [`${stripe}/customers/cus_1`, "DELETE"], [`${stripe}/subscription_items/si_1`, "DELETE"],
      ["http://api.stripe.com:80/v1/customers", "POST"], ["https://api.stripe.com.evil.example:443/v1/customers", "POST"],
      ["https://api.hubapi.com/crm/v3/objects/contacts", "GET"],
    ] as const) expect(() => check(url, method), url).toThrow(EgressDeniedError);
  });

  it("every start of a child process in the API is behind the local claude refusal", () => {
    const root = resolve(__dirname, "../..");
    const starting = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.includes("__tests__"))
      .filter(f => /from "(node:)?child_process"/.test(readFileSync(join(root, f), "utf8")));
    expect(starting.sort()).toEqual(["modules/agent/claude-local.ts", "modules/company/builder.ts"]);
    for (const f of starting) {
      const source = readFileSync(join(root, f), "utf8");
      const guard = source.indexOf("  assertLocalClaudeAllowed();");
      expect(guard, f).toBeGreaterThan(0);
      expect(guard, f).toBeLessThan(source.indexOf("= spawn("));
    }
  });
});
