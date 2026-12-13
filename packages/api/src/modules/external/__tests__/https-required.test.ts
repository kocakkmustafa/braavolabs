/**
 * BRA-093: the external-automation adapters send the tenant's API key / webhook
 * secret, so they accept https:// only. The one exception is a local-development
 * flag (EXTERNAL_ALLOW_INSECURE_HTTP="true") that allows http:// to a LOOPBACK
 * host and nothing else.
 *
 * Hermetic: DNS and both transports are mocked.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dns.lookup }));
const https = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ request: https.request }));
const http = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:http", () => ({ request: http.request }));

import { HTTP_NOT_ALLOWED_MESSAGE, assertPublicUrl, externalFetch } from "../adapters/types";
import { n8nAdapter } from "../adapters/n8n";
import { makeAdapter } from "../adapters/make";
import { genericAdapter } from "../adapters/generic";

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
const cfg = (baseUrl: string) => ({ baseUrl, apiKey: "SECRET-API-KEY", cursor: null });

/** Answer every request on the given transport with 200 {data: []}; returns the observed request options. */
function mockOk(transport: { request: ReturnType<typeof vi.fn> }): Array<Record<string, any>> {
  const seen: Array<Record<string, any>> = [];
  transport.request.mockImplementation((options: Record<string, any>, callback: (m: unknown) => void) => {
    const request = new EventEmitter() as EventEmitter & { end: (b?: unknown) => void };
    request.end = () => {
      seen.push(options);
      const message = new EventEmitter() as EventEmitter & Record<string, unknown>;
      message.rawHeaders = ["content-type", "application/json"];
      message.statusCode = 200;
      message.statusMessage = "OK";
      message.destroy = vi.fn();
      callback(message);
      queueMicrotask(() => {
        message.emit("data", Buffer.from('{"data":[]}'));
        message.emit("end");
      });
    };
    return request;
  });
  return seen;
}

beforeEach(() => {
  delete process.env.EXTERNAL_ALLOW_INSECURE_HTTP;
});
afterEach(() => {
  delete process.env.EXTERNAL_ALLOW_INSECURE_HTTP;
  dns.lookup.mockReset();
  https.request.mockReset();
  http.request.mockReset();
});

describe("https is required by default", () => {
  const PLAIN_HTTP = [
    "http://automation.example.com/hooks",
    "http://93.184.216.34/api/v1/executions",
    "http://127.0.0.1:5678/",
    "http://localhost:5678/",
    "http://[::1]:5678/",
    "HTTP://AUTOMATION.EXAMPLE.COM/",
  ];
  for (const url of PLAIN_HTTP) {
    it(`assertPublicUrl refuses ${url} before any DNS or socket`, async () => {
      dns.lookup.mockResolvedValue(PUBLIC);
      await expect(assertPublicUrl(url)).rejects.toThrow(HTTP_NOT_ALLOWED_MESSAGE);
      expect(dns.lookup).not.toHaveBeenCalled();
      expect(http.request).not.toHaveBeenCalled();
    });
  }

  it("every adapter entry point refuses an http:// base URL and the API key never leaves", async () => {
    dns.lookup.mockResolvedValue(PUBLIC);
    const url = "http://automation.example.com/";
    await expect(n8nAdapter.fetchExecutions(cfg(url))).rejects.toThrow(HTTP_NOT_ALLOWED_MESSAGE);
    await expect(n8nAdapter.discoverWorkflows!(cfg(url))).rejects.toThrow(HTTP_NOT_ALLOWED_MESSAGE);
    await expect(n8nAdapter.setActive!(cfg(url), "1", true)).rejects.toThrow(HTTP_NOT_ALLOWED_MESSAGE);
    await expect(makeAdapter.fetchExecutions(cfg("http://eu1.make.example.com/api/v2/scenarios/1/logs"))).rejects.toThrow(
      HTTP_NOT_ALLOWED_MESSAGE,
    );
    await expect(genericAdapter.fetchExecutions(cfg(url))).rejects.toThrow(HTTP_NOT_ALLOWED_MESSAGE);
    await expect(
      genericAdapter.triggerWorkflow!(cfg("https://feed.example.com/"), "http://hooks.example.com/x"),
    ).rejects.toThrow(HTTP_NOT_ALLOWED_MESSAGE);
    expect(http.request).not.toHaveBeenCalled();
    expect(https.request).not.toHaveBeenCalled();
  });

  it("externalFetch re-checks the scheme itself (a caller that skipped assertPublicUrl cannot reach a socket)", async () => {
    dns.lookup.mockResolvedValue(PUBLIC);
    await expect(externalFetch("http://automation.example.com/x", { headers: { "X-N8N-API-KEY": "K" } })).rejects.toThrow(
      HTTP_NOT_ALLOWED_MESSAGE,
    );
    expect(http.request).not.toHaveBeenCalled();
  });

  it("the stored-connection message tells the user what to do", () => {
    expect(HTTP_NOT_ALLOWED_MESSAGE).toMatch(/https:\/\//);
    expect(HTTP_NOT_ALLOWED_MESSAGE).toMatch(/Delete this connection and add it again/);
  });

  it("https still works exactly as before", async () => {
    dns.lookup.mockResolvedValue(PUBLIC);
    const seen = mockOk(https);
    const result = await n8nAdapter.fetchExecutions(cfg("https://automation.example.com"));
    expect(result.executions).toEqual([]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.hostname ?? seen[0]!.host).toBeDefined();
    expect(http.request).not.toHaveBeenCalled();
  });
});

describe("local-development flag (EXTERNAL_ALLOW_INSECURE_HTTP)", () => {
  it("only the literal \"true\" turns it on", async () => {
    for (const v of ["1", "TRUE", "True", "yes", "false", ""]) {
      process.env.EXTERNAL_ALLOW_INSECURE_HTTP = v;
      await expect(assertPublicUrl("http://127.0.0.1:5678/")).rejects.toThrow(HTTP_NOT_ALLOWED_MESSAGE);
    }
  });

  it("allows http:// to loopback hosts and sends the request over plain http", async () => {
    process.env.EXTERNAL_ALLOW_INSECURE_HTTP = "true";
    for (const url of ["http://127.0.0.1:5678/", "http://[::1]:5678/"]) {
      await expect(assertPublicUrl(url)).resolves.toBeInstanceOf(URL);
    }
    const seen = mockOk(http);
    const result = await n8nAdapter.fetchExecutions(cfg("http://127.0.0.1:5678"));
    expect(result.executions).toEqual([]);
    expect(seen).toHaveLength(1);
    expect(https.request).not.toHaveBeenCalled();
  });

  it("still refuses plain http to private, link-local, metadata and public hosts", async () => {
    process.env.EXTERNAL_ALLOW_INSECURE_HTTP = "true";
    dns.lookup.mockResolvedValue(PUBLIC);
    for (const url of [
      "http://10.0.0.5/",
      "http://192.168.1.10/",
      "http://169.254.169.254/latest/meta-data/",
      "http://automation.example.com/",
      "http://93.184.216.34/",
      "http://localhost.evil.example.com/", // a name that merely starts with "localhost"
      "http://127.0.0.1.evil.example.com/",
      "http://[::ffff:10.0.0.5]/",
    ]) {
      await expect(assertPublicUrl(url)).rejects.toThrow();
    }
    expect(http.request).not.toHaveBeenCalled();
  });

  it("does not loosen https: a loopback https URL is still refused", async () => {
    process.env.EXTERNAL_ALLOW_INSECURE_HTTP = "true";
    await expect(assertPublicUrl("https://127.0.0.1/")).rejects.toThrow();
    await expect(assertPublicUrl("https://localhost/")).rejects.toThrow();
  });

  it("userinfo tricks and look-alike loopback spellings are refused even with the flag on", async () => {
    process.env.EXTERNAL_ALLOW_INSECURE_HTTP = "true";
    dns.lookup.mockResolvedValue(PUBLIC);
    // hostname is evil.example.com, not loopback
    await expect(assertPublicUrl("http://127.0.0.1@evil.example.com/")).rejects.toThrow(HTTP_NOT_ALLOWED_MESSAGE);
    // hostname is loopback but credentials in the URL are never accepted
    await expect(assertPublicUrl("http://evil.example.com@127.0.0.1/")).rejects.toThrow(/credentials/i);
    // fail-closed: only the exact names localhost / 127.0.0.1 / ::1 count as loopback
    for (const url of [
      "http://[::ffff:127.0.0.1]/",
      "http://localhost./",
      "http://127.0.0.2/",
      "http://foo.localhost/",
      "http://0.0.0.0/",
    ]) {
      await expect(assertPublicUrl(url)).rejects.toThrow(HTTP_NOT_ALLOWED_MESSAGE);
    }
    expect(http.request).not.toHaveBeenCalled();
  });

  /** Answer every request on the transport with a redirect to `location`. */
  function mockRedirect(transport: { request: ReturnType<typeof vi.fn> }, location: string) {
    transport.request.mockImplementation((_o: Record<string, any>, callback: (m: unknown) => void) => {
      const request = new EventEmitter() as EventEmitter & { end: (b?: unknown) => void };
      request.end = () => {
        const message = new EventEmitter() as EventEmitter & Record<string, unknown>;
        message.rawHeaders = ["location", location];
        message.statusCode = 302;
        message.statusMessage = "Found";
        message.destroy = vi.fn();
        callback(message);
        queueMicrotask(() => message.emit("end"));
      };
      return request;
    });
  }

  it("a redirect from the allowed local http origin to another loopback port or to https is not followed", async () => {
    process.env.EXTERNAL_ALLOW_INSECURE_HTTP = "true";
    dns.lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]); // the name "localhost"
    for (const location of ["http://127.0.0.1:9999/", "https://127.0.0.1:5678/", "http://localhost:5678/"]) {
      http.request.mockReset();
      mockRedirect(http, location);
      await expect(n8nAdapter.fetchExecutions(cfg("http://127.0.0.1:5678"))).rejects.toThrow(
        "Cross-origin redirects are not allowed",
      );
      expect(http.request).toHaveBeenCalledTimes(1);
    }
    expect(https.request).not.toHaveBeenCalled();
  });

  it("an https origin cannot redirect the request (and the API key) down to plain http", async () => {
    dns.lookup.mockResolvedValue(PUBLIC);
    mockRedirect(https, "http://automation.example.com/executions");
    await expect(n8nAdapter.fetchExecutions(cfg("https://automation.example.com"))).rejects.toThrow(
      "Cross-origin redirects are not allowed",
    );
    expect(https.request).toHaveBeenCalledTimes(1);
    expect(http.request).not.toHaveBeenCalled();
  });
});
