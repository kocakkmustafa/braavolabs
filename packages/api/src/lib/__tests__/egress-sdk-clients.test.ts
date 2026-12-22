/**
 * BRA-504 / ONY-09 c — the Anthropic SDK and google-auth-library send through
 * their own HTTP stacks. The real libraries run here; only https.request is
 * replaced, and it lands on a loopback server. No provider is contacted.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { JWT, OAuth2Client } from "google-auth-library";

vi.mock("../../config/env", () => ({ env: {
  OFFLINE_MODE: false,
  GOOGLE_PUBSUB_AUDIENCE: "https://api.example/pubsub",
  GOOGLE_PUBSUB_SA_EMAIL: "push@example.invalid",
} }));
vi.mock("../db", () => ({ prisma: {}, tenantTx: vi.fn() }));
vi.mock("../logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { bindGoogleAuthClient, bindSdkRequest, EgressDeniedError } from "../egress-guard";
import { isEgressRuleDenial, serviceEgressRuleFor } from "../egress-rules";
import { chatCompletion } from "../../services/ai-client";
import { releaseMemberConfig, withMemberPayer } from "../member-key-scope";
import { verifyPubSubPushToken } from "../../modules/billing/iap/google";

type Reply = { status: number; headers?: Record<string, string>; body?: unknown };
const sent: string[] = [];
let replies: Reply[] = [];
let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      sent.push(`${req.method} ${req.headers["x-test-origin"] ?? "direct"}${req.url}`);
      const r = replies.shift() ?? { status: 500, body: {} };
      res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
      res.end(JSON.stringify(r.body ?? {}));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));

beforeEach(() => {
  sent.length = 0;
  replies = [];
  vi.stubEnv("EGRESS_RULES_ENFORCE", undefined);
  vi.stubEnv("ANTHROPIC_BASE_URL", undefined);
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) vi.stubEnv(name, undefined);
  // Every HTTPS request of either library ends at the loopback server.
  vi.spyOn(https, "request").mockImplementation(((target: any, options: any, cb: any) => {
    const url = target instanceof URL ? target : new URL(typeof target === "string" ? target : `https://${target.hostname}${target.path}`);
    const opts = target instanceof URL || typeof target === "string" ? options : target;
    const headers = Object.fromEntries(new Headers(
      Object.entries(opts.headers ?? {}).map(([k, v]) => [k, String(v)] as [string, string])));
    return http.request({
      host: "127.0.0.1", port, path: url.pathname + url.search, method: opts.method,
      headers: { ...headers, host: "127.0.0.1", "x-test-origin": url.origin },
    }, typeof options === "function" ? options : cb);
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const enforce = () => vi.stubEnv("EGRESS_RULES_ENFORCE", "true");
const message = {
  id: "msg_1", type: "message", role: "assistant", model: "claude-test", stop_reason: "end_turn",
  content: [{ type: "text", text: "hi" }], usage: { input_tokens: 1, output_tokens: 1 },
};
const ask = () => chatCompletion(
  { provider: "ANTHROPIC", model: "claude-test", apiKey: "synthetic-key" } as never,
  "system", [{ role: "user", content: "hello" }], 16,
);

describe("EKP-03 c: a member's own Anthropic key", () => {
  const send = () => withMemberPayer({ runId: "r", userId: "u" }, () => chatCompletion(
    releaseMemberConfig({ provider: "ANTHROPIC" as const, model: "claude-haiku-4-5", apiKey: "synthetic" }), "s", [{ role: "user", content: "u" }], 10));

  it("goes to the provider's own address, whatever gateway the environment names", async () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example.invalid");
    replies = [{ status: 401 }];
    await expect(send()).rejects.toThrow();
    expect(sent).toEqual(["POST https://api.anthropic.com/v1/messages"]);
  });

  it("does not follow a redirect to another host", async () => {
    replies = Array(4).fill({ status: 307, headers: { location: "https://elsewhere.example.invalid/v1/messages" } });
    await expect(send()).rejects.toThrow();
    expect(new Set(sent)).toEqual(new Set(["POST https://api.anthropic.com/v1/messages"]));
  }, 30_000);
});

describe("Anthropic SDK", () => {
  it("OFF: sends as before, including to an overridden base URL and across a redirect", async () => {
    replies = [
      { status: 307, headers: { location: `http://127.0.0.1:${port}/moved` } },
      { status: 200, body: message },
    ];
    vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${port}`);
    await expect(ask()).resolves.toMatchObject({ content: "hi" });
    expect(sent).toEqual(["POST direct/v1/messages", "POST direct/moved"]);
  });

  it("ON: the provider rule matches and the call leaves", async () => {
    enforce();
    replies = [{ status: 200, body: message }];
    await expect(ask()).resolves.toMatchObject({ content: "hi" });
    expect(sent).toEqual(["POST https://api.anthropic.com/v1/messages"]);
  });

  it("ON: an overridden base URL is refused without a socket or a retry", async () => {
    enforce();
    for (const base of [`http://127.0.0.1:${port}`, "https://proxy.example", "https://api.anthropic.com.evil.example"]) {
      vi.stubEnv("ANTHROPIC_BASE_URL", base);
      await expect(ask()).rejects.toThrow("Refusing to call ANTHROPIC: destination policy rejected the request.");
    }
    expect(sent).toEqual([]);
    expect(https.request).not.toHaveBeenCalled();
  });

  it("ON: a redirect from the provider is not followed", async () => {
    enforce();
    replies = Array.from({ length: 3 }, () => ({ status: 307, headers: { location: `http://127.0.0.1:${port}/moved` } }));
    await expect(ask()).rejects.toThrow(/ANTHROPIC API error 502/);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.some(line => line.includes("/moved"))).toBe(false);
  }, 20_000);
});

describe("google-auth-library", () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const jwt = () => bindGoogleAuthClient(new JWT({ email: "sa@example.invalid", key: privateKey, scopes: ["scope"] }));
  const oauth = () => bindGoogleAuthClient(new OAuth2Client("client", "secret", "https://app.example/cb"));

  it("ON: code exchange, service-account token and signing certificates match their rules", async () => {
    enforce();
    replies = [
      { status: 200, body: { id_token: "synthetic" } },
      { status: 200, body: { access_token: "synthetic", expires_in: 3600 } },
      { status: 200, body: {} },
    ];
    await expect(oauth().getToken("code")).resolves.toMatchObject({ tokens: { id_token: "synthetic" } });
    await expect(jwt().getAccessToken()).resolves.toMatchObject({ token: "synthetic" });
    await expect(oauth().getFederatedSignonCertsAsync()).resolves.toBeDefined();
    expect(sent).toEqual([
      "POST https://oauth2.googleapis.com/token",
      "POST https://oauth2.googleapis.com/token",
      "GET https://www.googleapis.com/oauth2/v1/certs",
    ]);
  });

  it("ON: a destination without a rule is refused without a socket or a retry; OFF it leaves", async () => {
    const client = oauth();
    client.setCredentials({ access_token: "synthetic", expiry_date: Date.now() + 3_600_000 });
    enforce();
    await expect(client.request({ url: "https://www.googleapis.com/drive/v3/files", retry: true })).rejects.toBeInstanceOf(EgressDeniedError);
    await expect(client.getTokenInfo("synthetic")).rejects.toThrow(EgressDeniedError);
    await expect(client.revokeToken("synthetic")).rejects.toThrow(EgressDeniedError);
    expect(https.request).not.toHaveBeenCalled();
    vi.stubEnv("EGRESS_RULES_ENFORCE", undefined);
    replies = [{ status: 200, body: { files: [] } }];
    await client.request({ url: "https://www.googleapis.com/drive/v3/files" });
    expect(sent).toEqual(["GET https://www.googleapis.com/drive/v3/files"]);
  });

  it("ON: a redirect from a rule destination is not followed; OFF it is", async () => {
    const hop = { status: 302, headers: { location: `http://127.0.0.1:${port}/moved` } };
    enforce();
    replies = Array.from({ length: 6 }, () => hop);
    await expect(oauth().getFederatedSignonCertsAsync()).rejects.toThrow();
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.some(line => line.includes("/moved"))).toBe(false);
    sent.length = 0;
    vi.stubEnv("EGRESS_RULES_ENFORCE", undefined);
    replies = [hop, { status: 200, body: {} }];
    await oauth().getFederatedSignonCertsAsync();
    expect(sent.at(-1)).toContain("/moved");
  }, 20_000);

  it("the Pub/Sub verifier asks only for the signing certificates", async () => {
    enforce();
    replies = [{ status: 200, body: {} }];
    const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const token = `${part({ alg: "RS256", kid: "k" })}.${part({ aud: "x" })}.${part("s")}`;
    await expect(verifyPubSubPushToken(`Bearer ${token}`)).resolves.toEqual({ ok: false, reason: "token-verification-failed" });
    expect(sent).toEqual(["GET https://www.googleapis.com/oauth2/v1/certs"]);
  });

  it("the Google rules stay narrow", () => {
    expect(serviceEgressRuleFor("https://oauth2.googleapis.com/token", "POST")?.id).toBe("sso.google.token");
    expect(serviceEgressRuleFor("https://www.googleapis.com/oauth2/v1/certs", "GET")?.id).toBe("sso.google.certs");
    for (const [url, method] of [
      ["https://oauth2.googleapis.com/token", "GET"], ["https://oauth2.googleapis.com/tokeninfo", "POST"],
      ["https://oauth2.googleapis.com/revoke", "POST"], ["https://www.googleapis.com/drive/v3/files", "GET"],
    ] as const) expect(serviceEgressRuleFor(url, method), url).toBeUndefined();
  });
});

describe("bindSdkRequest", () => {
  it("leaves the options alone OFF, forbids redirects or throws ON", () => {
    const options: { method?: string; redirect?: RequestInit["redirect"] } = { method: "post", redirect: "follow" };
    bindSdkRequest("https://x.example/", options);
    expect(options.redirect).toBe("follow");
    enforce();
    bindSdkRequest("https://api.anthropic.com/v1/messages", options);
    expect(options.redirect).toBe("error");
    let denied: unknown;
    try { bindSdkRequest(new URL("https://x.example/"), {}); } catch (err) { denied = err; }
    expect(denied).toBeInstanceOf(EgressDeniedError);
    expect(isEgressRuleDenial(denied)).toBe(true);
    expect(isEgressRuleDenial(new Error("boom"))).toBe(false);
  });
});

it("no source file builds an SDK client outside the bound constructors", () => {
  const root = resolve(__dirname, "../..");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.includes("__tests__"));
  const importing: string[] = [];
  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    if (/from "google-auth-library"/.test(source)) {
      importing.push(file);
      const built = source.match(/new (OAuth2Client|JWT|GoogleAuth|Compute|UserRefreshClient)\(/g)?.length ?? 0;
      const bound = source.match(/bindGoogleAuthClient\(new (OAuth2Client|JWT)\(/g)?.length ?? 0;
      expect(bound, file).toBe(built);
    }
    if (/from "@anthropic-ai\/sdk"/.test(source)) {
      importing.push(file);
      expect(source, file).not.toMatch(/new Anthropic\(/);
    }
  }
  expect(importing.sort()).toEqual([
    "lib/egress-guard.ts", "modules/auth/auth.service.ts", "modules/billing/iap/google.ts", "services/ai-client.ts",
  ]);
});
