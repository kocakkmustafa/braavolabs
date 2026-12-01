/**
 * OIDC discovery and token exchange: outbound request validation.
 *
 * Hermetic (DNS + HTTPS transport mocked). Pins that endpoints advertised by an
 * identity provider's discovery document are validated before they are stored,
 * that stored endpoints are re-validated when the client secret is sent, and
 * that redirects never leave the original origin.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dns.lookup }));
const https = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ request: https.request }));

const db = vi.hoisted(() => ({ find: vi.fn(), update: vi.fn() }));
vi.mock("../../../lib/db", () => ({
  prisma: { oidcConnection: { findUnique: db.find, update: db.update } },
}));
const redis = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../../../lib/redis", () => ({ redis }));
vi.mock("../../../lib/encryption", () => ({ encrypt: vi.fn(), decrypt: vi.fn(() => "client-secret") }));
vi.mock("../../../lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("../../../config/env", () => ({ env: { APP_URL: "https://app.example.com" } }));

import { consumeCallback, getOidcConnection } from "../sso.service";

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
const ISSUER = "https://idp.example.com";

function mockTransport(replies: Array<{ status: number; headers?: Record<string, string>; body?: unknown }>) {
  const seen: Array<Record<string, any>> = [];
  const queue = [...replies];
  https.request.mockImplementation((options: Record<string, any>, callback: (m: unknown) => void) => {
    const request = new EventEmitter() as EventEmitter & { end: (b?: unknown) => void };
    request.end = () => {
      seen.push(options);
      const reply = queue.shift();
      if (!reply) throw new Error("no reply configured");
      const message = new EventEmitter() as EventEmitter & Record<string, unknown>;
      message.rawHeaders = Object.entries(reply.headers ?? {}).flatMap(([k, v]) => [k, v]);
      message.statusCode = reply.status;
      message.statusMessage = "TEST";
      message.destroy = vi.fn();
      callback(message);
      queueMicrotask(() => {
        if (reply.body !== undefined) message.emit("data", Buffer.from(JSON.stringify(reply.body)));
        message.emit("end");
      });
    };
    return request;
  });
  return seen;
}

function staleConnection(overrides: Record<string, unknown> = {}) {
  return {
    id: "conn-1",
    tenantId: "tenant-1",
    isActive: true,
    issuer: ISSUER,
    discoveryUrl: null,
    discoveredAt: null,
    authorizationEndpoint: null,
    tokenEndpoint: null,
    jwksUri: null,
    clientId: "client-1",
    encryptedSecret: "enc",
    redirectUri: "https://api.example.com/cb",
    scopes: "openid email",
    domains: "",
    ...overrides,
  };
}

const goodDoc = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
};

beforeEach(() => {
  dns.lookup.mockResolvedValue(PUBLIC);
  db.update.mockResolvedValue({});
});

afterEach(() => {
  dns.lookup.mockReset();
  https.request.mockReset();
  db.find.mockReset();
  db.update.mockReset();
  redis.call.mockReset();
});

describe("discovery document endpoints are validated before storage", () => {
  const rejected: Array<[string, Record<string, string>]> = [
    ["a metadata-address token endpoint", { token_endpoint: "https://169.254.169.254/token" }],
    ["a loopback token endpoint", { token_endpoint: "https://127.0.0.1/token" }],
    ["a mapped-loopback token endpoint", { token_endpoint: "https://[::ffff:127.0.0.1]/token" }],
    ["a private-range token endpoint", { token_endpoint: "https://10.0.0.8/token" }],
    ["a plain-http token endpoint", { token_endpoint: "http://idp.example.com/token" }],
    ["a token endpoint with embedded credentials", { token_endpoint: "https://u:p@idp.example.com/token" }],
    ["an internal jwks endpoint", { jwks_uri: "https://192.168.0.4/jwks" }],
    ["a plain-http authorization endpoint", { authorization_endpoint: "http://idp.example.com/authorize" }],
    ["a javascript: authorization endpoint", { authorization_endpoint: "javascript:alert(1)" }],
  ];
  for (const [name, patch] of rejected) {
    it(`refuses ${name}`, async () => {
      db.find.mockResolvedValue(staleConnection());
      mockTransport([{ status: 200, body: { ...goodDoc, ...patch } }]);
      await expect(getOidcConnection("tenant-1")).rejects.toMatchObject({ statusCode: 400 });
      expect(db.update).not.toHaveBeenCalled();
    });
  }

  it("refuses a token endpoint whose hostname resolves to an internal address", async () => {
    db.find.mockResolvedValue(staleConnection());
    mockTransport([{ status: 200, body: { ...goodDoc, token_endpoint: "https://token.evil.example/token" } }]);
    dns.lookup
      .mockResolvedValueOnce(PUBLIC) // discovery host
      .mockResolvedValueOnce([{ address: "10.0.0.9", family: 4 }]); // token host
    await expect(getOidcConnection("tenant-1")).rejects.toMatchObject({ statusCode: 400 });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("refuses a document missing the token endpoint", async () => {
    db.find.mockResolvedValue(staleConnection());
    const { token_endpoint: _omit, ...partial } = goodDoc;
    mockTransport([{ status: 200, body: partial }]);
    await expect(getOidcConnection("tenant-1")).rejects.toMatchObject({ statusCode: 400 });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("accepts public https endpoints, including on a different origin than the issuer", async () => {
    db.find.mockResolvedValue(staleConnection());
    mockTransport([
      { status: 200, body: { ...goodDoc, token_endpoint: "https://oauth2.example.net/token" } },
    ]);
    const conn = await getOidcConnection("tenant-1");
    expect(conn.tokenEndpoint).toBe("https://oauth2.example.net/token");
    expect(db.update).toHaveBeenCalledTimes(1);
  });
});

describe("discovery fetch", () => {
  it("does not follow a redirect to an internal address", async () => {
    db.find.mockResolvedValue(staleConnection());
    const seen = mockTransport([
      { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data/" } },
      { status: 200, body: goodDoc },
    ]);
    await expect(getOidcConnection("tenant-1")).rejects.toMatchObject({ statusCode: 400 });
    expect(seen).toHaveLength(1);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("refuses a discovery host that now resolves to an internal address (DNS answer change)", async () => {
    db.find.mockResolvedValue(staleConnection());
    dns.lookup.mockReset();
    dns.lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    await expect(getOidcConnection("tenant-1")).rejects.toMatchObject({ statusCode: 400 });
    expect(https.request).not.toHaveBeenCalled();
  });

  it("refuses an http discovery URL", async () => {
    db.find.mockResolvedValue(staleConnection({ issuer: "http://idp.example.com" }));
    await expect(getOidcConnection("tenant-1")).rejects.toMatchObject({ statusCode: 400 });
    expect(https.request).not.toHaveBeenCalled();
  });
});

describe("token exchange re-validates the stored endpoint", () => {
  const fresh = (tokenEndpoint: string) =>
    staleConnection({
      discoveredAt: new Date(),
      authorizationEndpoint: `${ISSUER}/authorize`,
      tokenEndpoint,
      jwksUri: `${ISSUER}/jwks`,
    });

  beforeEach(() => {
    redis.call.mockResolvedValue(JSON.stringify({ tenantId: "tenant-1", codeVerifier: "v" }));
  });

  for (const endpoint of [
    "https://169.254.169.254/token",
    "https://127.0.0.1/token",
    "https://[::ffff:127.0.0.1]/token",
    "http://idp.example.com/token",
  ]) {
    it(`never sends the client secret to ${endpoint}`, async () => {
      db.find.mockResolvedValue(fresh(endpoint));
      await expect(consumeCallback({ code: "c", state: "s" })).rejects.toThrow();
      expect(https.request).not.toHaveBeenCalled();
    });
  }

  it("does not follow a redirect carrying the client secret to another origin", async () => {
    db.find.mockResolvedValue(fresh(`${ISSUER}/token`));
    const seen = mockTransport([
      { status: 307, headers: { location: "https://169.254.169.254/collect" } },
    ]);
    await expect(consumeCallback({ code: "c", state: "s" })).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });

  it("refuses when the token host now resolves to an internal address (DNS answer change)", async () => {
    db.find.mockResolvedValue(fresh(`${ISSUER}/token`));
    dns.lookup.mockReset();
    dns.lookup.mockResolvedValue([{ address: "10.0.0.7", family: 4 }]);
    await expect(consumeCallback({ code: "c", state: "s" })).rejects.toThrow();
    expect(https.request).not.toHaveBeenCalled();
  });
});
