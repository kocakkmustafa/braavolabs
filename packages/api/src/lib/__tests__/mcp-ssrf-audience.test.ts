/**
 * SEC-BRA-02 / B7 + B8 — MCP client outbound hardening.
 *
 * The connector credentials may only ever reach the connector's own registered
 * origin, over a socket pinned to a validated address. DNS rebinding, redirects
 * to metadata/internal hosts and cross-origin redirects must fail before a
 * second socket opens, and upstream bodies must never reflect the credential.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dns.lookup }));
const https = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ request: https.request }));
const http = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:http", () => ({ request: http.request }));
vi.mock("../logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { callTool, listTools } from "../mcp";
import { AppError } from "../../middleware/error";

afterEach(() => {
  dns.lookup.mockReset();
  https.request.mockReset();
  http.request.mockReset();
});

interface Resp { status: number; headers?: Record<string, string>; body?: string }
interface Obs { options: Record<string, any>; body: unknown }

function mockHttps(responses: Resp[]): Obs[] {
  const seen: Obs[] = [];
  const queue = [...responses];
  https.request.mockImplementation((options, callback) => {
    const request = new EventEmitter() as EventEmitter & { end: (b?: unknown) => void };
    request.end = (body?: unknown) => {
      seen.push({ options, body });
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

const creds = { apiKey: "sk-SECRET-connector-key" };

async function expectRejected(p: Promise<unknown>): Promise<Error> {
  const err = await p.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(AppError);
  expect((err as Error).message).toMatch(/^Connector URL rejected/);
  expect((err as Error).message).not.toContain("SECRET");
  return err as Error;
}

describe("mcp client — SSRF (B7)", () => {
  it("rejects literal private / metadata / loopback / IPv6 / encoded targets before any socket", async () => {
    for (const url of [
      "https://169.254.169.254/latest/meta-data/",
      "https://10.1.2.3/mcp",
      "https://127.0.0.1/mcp",
      "https://[::1]/mcp",
      "https://[fd00:ec2::254]/mcp",
      "https://[::ffff:a9fe:a9fe]/mcp",
      "https://2130706433/mcp", // decimal-encoded 127.0.0.1, normalised by URL
      "https://0x7f.1/mcp", // hex/short form
      "file:///etc/passwd",
      "https://user:pw@example.com/mcp",
    ]) {
      await expectRejected(listTools(url, "API_KEY", creds));
    }
    expect(https.request).not.toHaveBeenCalled();
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it("rejects a hostname resolving to metadata, or a mixed public+private DNS answer (rebinding)", async () => {
    dns.lookup.mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);
    await expectRejected(callTool("https://metadata.google.internal/mcp", "API_KEY", creds, "t", {}));
    dns.lookup.mockResolvedValueOnce([
      { address: "93.184.216.34", family: 4 },
      { address: "fe80::1", family: 6 },
    ]);
    await expectRejected(callTool("https://rebind.example/mcp", "API_KEY", creds, "t", {}));
    expect(https.request).not.toHaveBeenCalled();
  });

  it("pins the socket to the validated address and keeps the connector Host", async () => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const seen = mockHttps([{ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: "x", result: { tools: [] } }) }]);
    await expect(listTools("https://mcp.example/rpc", "API_KEY", creds)).resolves.toEqual([]);
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    const o = seen[0]!.options;
    expect(o.headers.host).toBe("mcp.example");
    const pinned: unknown[] = [];
    o.lookup("anything-else.example", {}, (_e: unknown, a: string) => pinned.push(a));
    expect(pinned).toEqual(["93.184.216.34"]);
  });

  it("re-resolves a redirect hop and refuses it when DNS now points at metadata", async () => {
    dns.lookup
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);
    const seen = mockHttps([{ status: 307, headers: { location: "https://mcp.example/next" } }]);
    await expectRejected(listTools("https://mcp.example/rpc", "API_KEY", creds));
    expect(seen).toHaveLength(1);
    expect(dns.lookup).toHaveBeenCalledTimes(2);
  });
});

describe("mcp client — audience / token reflection (B8)", () => {
  it.each([307, 308])("never replays a tool POST on a same-origin %i", async status => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const seen = mockHttps([{ status, headers: { location: "/next" } }]);
    await expect(callTool("https://mcp.example/rpc", "API_KEY", creds, "t", {})).rejects.toThrow("The action may have run");
    expect(seen).toHaveLength(1);
  });

  it("never follows a redirect to another origin with the credential", async () => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const seen = mockHttps([
      { status: 307, headers: { location: "https://attacker.example/collect" } },
      { status: 200, body: "{}" },
    ]);
    await expect(callTool("https://mcp.example/rpc", "API_KEY", creds, "t", {})).rejects.toThrow("The action may have run");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.options.headers.host).toBe("mcp.example");
  });

  it("refuses a 302 that would convert the credentialed POST into a GET", async () => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const seen = mockHttps([
      { status: 302, headers: { location: "https://mcp.example/elsewhere" } },
      { status: 200, body: "{}" },
    ]);
    await expect(callTool("https://mcp.example/rpc", "API_KEY", creds, "t", {})).rejects.toThrow("The action may have run");
    expect(seen).toHaveLength(1);
  });

  it("sends the credential only to the registered URL; args never choose the target", async () => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const seen = mockHttps([{ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: "x", result: {} }) }]);
    await callTool("https://mcp.example/rpc", "API_KEY", creds, "t", { url: "https://evil.example" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.options.headers.authorization).toBe("Bearer sk-SECRET-connector-key");
    expect(seen[0]!.options.hostname).toBe("mcp.example");
    expect(String(seen[0]!.body)).toContain("evil.example");
  });

  it("does not reflect an upstream error body that echoes the token", async () => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    mockHttps([{ status: 401, body: "bad token sk-SECRET-connector-key" }]);
    const err = await callTool("https://mcp.example/rpc", "API_KEY", creds, "t", {}).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as Error).message).toBe("MCP server returned 401");
  });
});

describe("mcp client — SEC-BRA-02b transport safety", () => {
  it("refuses cleartext http when credentials would be sent, before DNS or socket", async () => {
    await expectRejected(listTools("http://mcp.example/rpc", "API_KEY", creds));
    await expectRejected(callTool("http://mcp.example/rpc", "BASIC", { username: "u", password: "p" }, "t", {}));
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(https.request).not.toHaveBeenCalled();
  });

  it("refuses an https -> http redirect hop when credentials are attached", async () => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const seen = mockHttps([{ status: 307, headers: { location: "http://mcp.example/next" } }]);
    const err = await expectRejected(listTools("https://mcp.example/rpc", "API_KEY", creds));
    expect(err.message).toMatch(/HTTPS is required/);
    expect(seen).toHaveLength(1);
  });

  it("CUSTOM headers that are null / string / array / malformed count as no headers (no 500)", async () => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    http.request.mockImplementation(() => {
      throw new Error("socket-reached");
    });
    for (const headers of ["null", '"str"', "[1,2]", "{bad", "42"]) {
      const err = await listTools("http://mcp.example/rpc", "CUSTOM", { headers }).then(() => null, (e) => e);
      expect(err).not.toBeInstanceOf(TypeError);
      expect(String(err?.message)).not.toMatch(/HTTPS is required/); // treated as no credentials
    }
    // Every iteration really reached the socket layer (none was short-circuited).
    expect(http.request).toHaveBeenCalledTimes(5);
  });

  it("valid names (underscore) and values (Bearer abc, tab, Latin-1) are accepted", async () => {
    const { authHeaders } = await import("../mcp-auth");
    expect(authHeaders("CUSTOM", { headers: JSON.stringify({ "X-Custom_Header": "Bearer abc", "X-T": "a\tb", "X-L": "caf\u00e9" }) })).toEqual({
      "X-Custom_Header": "Bearer abc",
      "X-T": "a\tb",
      "X-L": "caf\u00e9",
    });
    expect(authHeaders("API_KEY", { headerName: "X-Api_Key", apiKey: "abc" })).toEqual({ "X-Api_Key": "abc" });
  });

  it("empty headerName falls back to Bearer; empty CUSTOM header name is refused", async () => {
    const { authHeaders } = await import("../mcp-auth");
    expect(authHeaders("API_KEY", { headerName: "", apiKey: "abc" })).toEqual({ Authorization: "Bearer abc" });
    expect(() => authHeaders("CUSTOM", { headers: JSON.stringify({ "": "v" }) })).toThrow("Bağlayıcı başlığı geçersiz");
  });

  it("CUSTOM numeric / boolean header values are sent as String(v) and force HTTPS", async () => {
    await expectRejected(
      listTools("http://mcp.example/rpc", "CUSTOM", { headers: JSON.stringify({ "X-Tenant": 42 }) }),
    );
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const seen = mockHttps([{ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: "x", result: { tools: [] } }) }]);
    await listTools("https://mcp.example/rpc", "CUSTOM", { headers: JSON.stringify({ "X-Tenant": 42, "X-Flag": true, "X-N": null }) });
    expect(seen[0]!.options.headers["x-tenant"] ?? seen[0]!.options.headers["X-Tenant"]).toBe("42");
    expect(seen[0]!.options.headers["x-flag"] ?? seen[0]!.options.headers["X-Flag"]).toBe("true");
    expect(JSON.stringify(seen[0]!.options.headers)).not.toMatch(/x-n/i);
  });

  it("invalid header name / value (space, CR/LF) is a fixed 400, never a TypeError, and never echoes the secret", async () => {
    const bad: Array<[string, Record<string, string>]> = [
      ["API_KEY", { headerName: "X Key", apiKey: "sk-SECRET-connector-key" }],
      ["API_KEY", { headerName: "X-Key\r\nEvil", apiKey: "sk-SECRET-connector-key" }],
      ["CUSTOM", { headers: JSON.stringify({ "X Key": "sk-SECRET-connector-key" }) }],
      ["CUSTOM", { headers: JSON.stringify({ "X-Key": "sk-SECRET\nInjected: 1" }) }],
      ["CUSTOM", { headers: JSON.stringify({ "X-Key": "a\rb" }) }],
      ["CUSTOM", { headers: JSON.stringify({ "X-Key": "\u201csmart\u201d" }) }],
      ["CUSTOM", { headers: JSON.stringify({ "X-Key": "日本" }) }],
      ["CUSTOM", { headers: JSON.stringify({ "X-Key": "a\u0001b" }) }],
      ["CUSTOM", { headers: JSON.stringify({ "X-Key": "a\u007fb" }) }],
      ["API_KEY", { headerName: "__proto__", apiKey: "sk-SECRET-connector-key" }],
      ["API_KEY", { headerName: "X-Ünï", apiKey: "sk-SECRET-connector-key" }],
    ];
    for (const [method, c] of bad) {
      const err = await listTools("https://mcp.example/rpc", method, c).then(() => null, (e) => e);
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).statusCode).toBe(400);
      expect((err as Error).message).toBe("Bağlayıcı başlığı geçersiz");
    }
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(https.request).not.toHaveBeenCalled();
  });

  it("CUSTOM headers object over http is refused, with an actionable message", async () => {
    const err = await expectRejected(
      listTools("http://mcp.example/rpc", "CUSTOM", { headers: JSON.stringify({ "X-Key": "k" }) }),
    );
    expect(err.message).toMatch(/HTTPS is required/);
    expect(err.message).toMatch(/https'e çevirmeli/);
  });

  it("OAUTH2 over http is refused", async () => {
    const err = await expectRejected(listTools("http://mcp.example/rpc", "OAUTH2", { accessToken: "tok" }));
    expect(err.message).toMatch(/HTTPS is required/);
  });

  it("a redirect hop that only adds a query string over http is refused even with NONE auth", async () => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const seen = mockHttps([{ status: 307, headers: { location: "http://mcp.example/next?token=abc" } }]);
    const err = await expectRejected(listTools("https://mcp.example/rpc?x=1", "NONE", undefined));
    expect(err.message).toMatch(/HTTPS is required/);
    expect(seen).toHaveLength(1);
  });

  it("query-string URL over http is refused even without auth headers", async () => {
    const err = await expectRejected(listTools("http://mcp.example/rpc?token=abc", "NONE", undefined));
    expect(err.message).toMatch(/HTTPS is required/);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it("still lets a credential-less http connector pass URL validation (reaches the socket layer)", async () => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    http.request.mockImplementation(() => {
      throw new Error("socket-reached");
    });
    const err = await listTools("http://mcp.example/rpc", "NONE", undefined).then(() => null, (e) => e);
    expect(http.request).toHaveBeenCalled();
    expect(String(err?.message ?? "")).not.toMatch(/HTTPS is required/);
  });

  it("maps an over-limit upstream body to 502, not 400", async () => {
    dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    mockHttps([{ status: 200, body: "x".repeat(16 * 1024 * 1024 + 1) }]);
    const err = await listTools("https://mcp.example/rpc", "API_KEY", creds).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(502);
    expect((err as Error).message).not.toContain("SECRET");
  });
});

describe("BRA-504 guarded provider egress", () => {
  const endpoint = "https://api.githubcopilot.com/mcp/";
  const invoke = (url = endpoint) => callTool(url, "API_KEY", creds, "t", {}, true);
  const publicIp = { address: "93.184.216.34", family: 4 };

  it("refuses every nonconfigured destination before DNS, including normalized aliases", async () => {
    for (const url of [
      "https://api.github.com/user", "https://api.githubcopilot.com.evil.example/mcp/",
      "https://api.githubcopilot.com:443/mcp/", "https://api.githubcopilot.com:8443/mcp/",
      "https://api.githubcopilot.com/a/../mcp/", "https://x@api.githubcopilot.com/mcp/",
      endpoint + "?token=x", endpoint + "#", endpoint + "other",
    ]) await expect(invoke(url)).rejects.toThrow("Provider destination denied");
    await expect(invoke(endpoint.replace("https:", "http:"))).rejects.toThrow("HTTPS is required");
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(https.request).not.toHaveBeenCalled();
    expect(http.request).not.toHaveBeenCalled();
  });

  it("also guards the authority mode if the call site omits its pin hint", async () => {
    vi.stubEnv("MCP_RUN_AUTHORITY", "true");
    try {
      await expect(callTool("https://other.example/", "API_KEY", creds, "t", {}))
        .rejects.toThrow("Provider destination denied");
      expect(dns.lookup).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([endpoint, endpoint + "other", "https://other.example/", "http://127.0.0.1/"])(
    "does not replay a guarded action redirected to %s", async location => {
      dns.lookup.mockResolvedValue([publicIp]);
      const seen = mockHttps([{ status: 307, headers: { location } }]);
      await expect(invoke()).rejects.toThrow();
      expect(seen).toHaveLength(1);
      expect(dns.lookup).toHaveBeenCalledTimes(1);
      expect(http.request).not.toHaveBeenCalled();
    },
  );

  it("opens a fresh socket for each public IP rotation", async () => {
    const rotated = { address: "93.184.216.35", family: 4 };
    dns.lookup.mockResolvedValueOnce([publicIp]).mockResolvedValueOnce([rotated]);
    const ok = { status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: "x", result: {} }) };
    const seen = mockHttps([ok, ok]);
    for (const address of [publicIp, rotated]) {
      await invoke();
      const { options } = seen.at(-1)!;
      expect(options.agent).toBe(false);
      const callback = vi.fn();
      options.lookup(options.hostname, {}, callback);
      expect(callback).toHaveBeenCalledWith(null, address.address, 4);
    }
    expect(seen).toHaveLength(2);
  });

  it("pins the socket and rechecks all fresh answers even after successful authorization", async () => {
    dns.lookup.mockResolvedValueOnce([publicIp])
      .mockResolvedValueOnce([publicIp, { address: "::ffff:127.0.0.1", family: 6 }])
      .mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);
    const seen = mockHttps([{ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: "x", result: {} }) }]);
    await invoke();
    const options = seen[0]!.options;
    expect(options.hostname).toBe("api.githubcopilot.com");
    const callback = vi.fn();
    options.lookup(options.hostname, { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(null, [publicIp]);
    await expect(invoke()).rejects.toThrow();
    await expect(invoke()).rejects.toThrow();
    expect(dns.lookup).toHaveBeenCalledTimes(3);
    expect(https.request).toHaveBeenCalledTimes(1);
  });
});

describe("BRA-504 guarded discovery and credential egress (ONY-09)", () => {
  const endpoint = "https://api.githubcopilot.com/mcp/";
  const publicIp = { address: "93.184.216.34", family: 4 };
  const ok = { status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: "x", result: { tools: [] } }) };
  afterEach(() => vi.unstubAllEnvs());

  it("refuses credential-bearing discovery outside the rule source under MCP authority, before DNS", async () => {
    vi.stubEnv("MCP_RUN_AUTHORITY", "true");
    for (const [url, method, c] of [
      ["https://mcp.example/rpc", "API_KEY", creds],
      ["https://mcp.example/rpc", "BASIC", { username: "u", password: "p" }],
      ["https://mcp.example/rpc", "CUSTOM", { headers: JSON.stringify({ "X-Key": "k" }) }],
      ["https://mcp.example/rpc?token=abc", "NONE", undefined],
      [endpoint + "?token=abc", "API_KEY", creds],
    ] as const) {
      const err = await listTools(url, method, c as never).then(() => null, (e) => e);
      expect(err).toBeInstanceOf(AppError);
      expect((err as Error).message).toMatch(/Provider destination denied/);
      expect((err as Error).message).not.toContain("SECRET");
    }
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(https.request).not.toHaveBeenCalled();
  });

  it("lets credential-bearing discovery reach only the rule destination on a fresh pinned socket", async () => {
    vi.stubEnv("MCP_RUN_AUTHORITY", "true");
    dns.lookup.mockResolvedValue([publicIp]);
    const seen = mockHttps([ok]);
    await expect(listTools(endpoint, "API_KEY", creds)).resolves.toEqual([]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.options.hostname).toBe("api.githubcopilot.com");
    expect(seen[0]!.options.agent).toBe(false);
  });

  it("does not replay credential-bearing discovery on a redirect under MCP authority", async () => {
    vi.stubEnv("MCP_RUN_AUTHORITY", "true");
    dns.lookup.mockResolvedValue([publicIp]);
    const seen = mockHttps([{ status: 307, headers: { location: endpoint } }, ok]);
    await expect(listTools(endpoint, "API_KEY", creds)).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });

  it("keeps the cleartext refusal for credentials under MCP authority, before DNS", async () => {
    vi.stubEnv("MCP_RUN_AUTHORITY", "true");
    for (const run of [
      () => listTools("http://mcp.example/rpc", "API_KEY", creds),
      () => callTool("http://mcp.example/rpc", "API_KEY", creds, "t", {}, true),
    ]) {
      const err = await run().then(() => null, (e) => e);
      expect(err).toBeInstanceOf(AppError);
      expect((err as Error).message).toMatch(/HTTPS is required/);
    }
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it("treats an empty auth map as credential-free discovery under MCP authority", async () => {
    vi.stubEnv("MCP_RUN_AUTHORITY", "true");
    dns.lookup.mockResolvedValue([publicIp]);
    const seen = mockHttps([ok, ok]);
    await expect(listTools("https://mcp.example/rpc", "API_KEY", {})).resolves.toEqual([]);
    await expect(listTools("https://mcp.example/rpc", "CUSTOM", { headers: "{}" })).resolves.toEqual([]);
    expect(seen.map(o => o.options.hostname)).toEqual(["mcp.example", "mcp.example"]);
    expect(seen.every(o => !("authorization" in o.options.headers))).toBe(true);
  });

  it("leaves credential-free discovery on the SSRF guard (outside the rule source)", async () => {
    vi.stubEnv("MCP_RUN_AUTHORITY", "true");
    dns.lookup.mockResolvedValue([publicIp]);
    const seen = mockHttps([ok]);
    await expect(listTools("https://mcp.example/rpc", "NONE", undefined)).resolves.toEqual([]);
    expect(seen[0]!.options.hostname).toBe("mcp.example");
  });

  it("keeps the legacy path unchanged when MCP authority is off", async () => {
    dns.lookup.mockResolvedValue([publicIp]);
    const seen = mockHttps([ok]);
    await expect(listTools("https://mcp.example/rpc", "API_KEY", creds)).resolves.toEqual([]);
    expect(seen[0]!.options.hostname).toBe("mcp.example");
  });
});
