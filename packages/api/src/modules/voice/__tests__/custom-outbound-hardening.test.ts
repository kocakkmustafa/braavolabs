/**
 * Custom voice provider: outbound request validation (hermetic; DNS and the
 * HTTPS transport are mocked).
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dns.lookup }));
const https = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ request: https.request }));

const db = vi.hoisted(() => ({ agent: vi.fn(), integration: vi.fn(), creds: { current: "" } }));
vi.mock("../../../lib/db", () => ({
  prisma: {
    voiceAgent: { findUnique: db.agent },
    integration: { findFirst: db.integration },
  },
}));
vi.mock("../../../lib/encryption", () => ({ decrypt: () => db.creds.current }));
vi.mock("../../../lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { customAdapter } from "../providers/custom";

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
const input = {
  voiceAgent: { id: "va-1", phoneNumber: "+10000000000" },
  calleeNumber: "+10000000001",
  disclosure: "This is an automated call.",
  prompt: "Say hello.",
} as any;

function useEndpoint(endpointUrl: string) {
  db.creds.current = JSON.stringify({ endpointUrl, apiKey: "KEY" });
}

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

beforeEach(() => {
  dns.lookup.mockResolvedValue(PUBLIC);
  db.agent.mockResolvedValue({ companyId: "company-1" });
  db.integration.mockResolvedValue({ credentials: "enc" });
});

afterEach(() => {
  dns.lookup.mockReset();
  https.request.mockReset();
  db.agent.mockReset();
  db.integration.mockReset();
});

describe("custom voice endpoint", () => {
  for (const endpoint of [
    "https://169.254.169.254/voice",
    "https://127.0.0.1/voice",
    "https://[::ffff:127.0.0.1]/voice",
    "https://10.0.0.4/voice",
    "http://voice.example.com",
  ]) {
    it(`is refused for ${endpoint}`, async () => {
      useEndpoint(endpoint);
      await expect(customAdapter.placeOutboundCall(input)).rejects.toMatchObject({ statusCode: 400 });
      expect(https.request).not.toHaveBeenCalled();
    });
  }

  it("is refused when the host now resolves to an internal address (DNS answer change)", async () => {
    useEndpoint("https://voice.example.com");
    dns.lookup
      .mockResolvedValueOnce(PUBLIC)
      .mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);
    await expect(customAdapter.placeOutboundCall(input)).rejects.toMatchObject({ statusCode: 400 });
    expect(https.request).not.toHaveBeenCalled();
  });

  it("does not follow a redirect that carries the bearer key off-origin", async () => {
    useEndpoint("https://voice.example.com");
    const seen = mockTransport([
      { status: 307, headers: { location: "https://169.254.169.254/collect" } },
      { status: 200, body: { id: "call-1" } },
    ]);
    // The first request reached the endpoint: the call may have been placed.
    await expect(customAdapter.placeOutboundCall(input)).rejects.toMatchObject({ statusCode: 502, code: "CALL_UNCONFIRMED" });
    expect(seen).toHaveLength(1);
  });

  it("places the call for a public https endpoint", async () => {
    useEndpoint("https://voice.example.com");
    const seen = mockTransport([{ status: 200, body: { id: "call-1" } }]);
    await expect(customAdapter.placeOutboundCall(input)).resolves.toEqual({ providerCallId: "call-1" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path).toBe("/calls/outbound");
  });
});
