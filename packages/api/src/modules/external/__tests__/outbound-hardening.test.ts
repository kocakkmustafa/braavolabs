/**
 * Outbound request validation for the external-automation adapters.
 *
 * Hermetic: DNS and the HTTPS transport are mocked, so nothing here touches the
 * network. Pins that every adapter request (a) is refused for internal and
 * special-purpose destinations, (b) re-validates the destination at request
 * time (DNS answers can change between the early check and the socket), and
 * (c) never follows a redirect to another origin.
 */
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dns.lookup }));
const https = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ request: https.request }));

import { n8nAdapter } from "../adapters/n8n";
import { makeAdapter } from "../adapters/make";
import { genericAdapter } from "../adapters/generic";

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

/** Queue HTTPS replies; returns the observed request options for assertions. */
function mockTransport(replies: Reply[]): Array<Record<string, any>> {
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
        if (reply.body !== undefined) message.emit("data", Buffer.from(reply.body));
        message.emit("end");
      });
    };
    return request;
  });
  return seen;
}

const cfg = (baseUrl: string) => ({ baseUrl, apiKey: "KEY", cursor: null });

afterEach(() => {
  dns.lookup.mockReset();
  https.request.mockReset();
});

const INTERNAL_URLS = [
  "https://169.254.169.254/latest/meta-data/",
  "https://127.0.0.1/",
  "https://[::1]/",
  "https://[::ffff:127.0.0.1]/",
  "https://[::ffff:7f00:1]/",
  "https://[::ffff:a9fe:a9fe]/",
  "https://10.0.0.5/",
  "https://192.168.1.10/",
  "https://localhost/",
  "https://api.localhost/",
];

describe("external adapters refuse internal destinations", () => {
  for (const url of INTERNAL_URLS) {
    it(`n8n / make / generic reject ${url} without opening a socket`, async () => {
      dns.lookup.mockResolvedValue(PUBLIC);
      await expect(n8nAdapter.fetchExecutions(cfg(url))).rejects.toThrow();
      await expect(n8nAdapter.discoverWorkflows!(cfg(url))).rejects.toThrow();
      await expect(n8nAdapter.setActive!(cfg(url), "1", true)).rejects.toThrow();
      await expect(
        makeAdapter.fetchExecutions(cfg(`${url}api/v2/scenarios/1/logs`)),
      ).rejects.toThrow();
      await expect(genericAdapter.fetchExecutions(cfg(url))).rejects.toThrow();
      await expect(
        genericAdapter.triggerWorkflow!(cfg("https://feed.example.com/"), url),
      ).rejects.toThrow();
      expect(https.request).not.toHaveBeenCalled();
    });
  }

  it("rejects a hostname whose answers include an internal address", async () => {
    dns.lookup.mockResolvedValue([...PUBLIC, { address: "10.1.2.3", family: 4 }]);
    await expect(n8nAdapter.fetchExecutions(cfg("https://n8n.example.com"))).rejects.toThrow();
    expect(https.request).not.toHaveBeenCalled();
  });
});

describe("external adapters validate again at request time", () => {
  it("refuses when DNS now answers with a special-purpose address (DNS answer change)", async () => {
    // First answer passes the early check; the answer used for the socket is internal.
    dns.lookup
      .mockResolvedValueOnce(PUBLIC)
      .mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);
    await expect(n8nAdapter.fetchExecutions(cfg("https://n8n.example.com"))).rejects.toThrow(
      /refusing to call/i,
    );
    expect(https.request).not.toHaveBeenCalled();
  });

  it("pins the socket to the address that was validated", async () => {
    dns.lookup.mockResolvedValue(PUBLIC);
    const seen = mockTransport([{ status: 200, body: JSON.stringify({ data: [] }) }]);
    await n8nAdapter.fetchExecutions(cfg("https://n8n.example.com"));
    expect(seen).toHaveLength(1);
    const callback = vi.fn();
    seen[0]!.lookup("n8n.example.com", {}, callback);
    expect(callback).toHaveBeenCalledWith(null, "93.184.216.34", 4);
  });
});

describe("external adapters do not follow redirects off-origin", () => {
  for (const location of [
    "https://169.254.169.254/latest/meta-data/",
    "https://127.0.0.1/admin",
    "https://[::ffff:127.0.0.1]/admin",
    "https://other.example.net/",
  ]) {
    it(`stops at a redirect to ${location}`, async () => {
      dns.lookup.mockResolvedValue(PUBLIC);
      const first = mockTransport([
        { status: 302, headers: { location } },
        { status: 200, body: "{}" },
      ]);
      await expect(n8nAdapter.fetchExecutions(cfg("https://n8n.example.com"))).rejects.toThrow();
      const second = mockTransport([
        { status: 302, headers: { location } },
        { status: 200, body: "{}" },
      ]);
      await expect(genericAdapter.fetchExecutions(cfg("https://feed.example.com/"))).rejects.toThrow();
      // Only the first hop of each call was ever sent.
      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);
    });
  }

  it("does not follow a redirect for a credential-bearing POST", async () => {
    dns.lookup.mockResolvedValue(PUBLIC);
    const seen = mockTransport([
      { status: 302, headers: { location: "https://169.254.169.254/" } },
    ]);
    await expect(
      genericAdapter.triggerWorkflow!(cfg("https://feed.example.com/"), "https://hooks.example.com/abc"),
    ).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });
});

describe("external adapters still work for public https hosts", () => {
  it("reads the execution list from a public n8n instance", async () => {
    dns.lookup.mockResolvedValue(PUBLIC);
    const seen = mockTransport([
      { status: 200, body: JSON.stringify({ data: [{ id: 9, status: "success" }] }) },
    ]);
    const result = await n8nAdapter.fetchExecutions(cfg("https://n8n.example.com"));
    expect(result.executions).toHaveLength(1);
    expect(result.executions[0]!.status).toBe("COMPLETED");
    expect(seen[0]!.path).toContain("/api/v1/executions");
  });
});
