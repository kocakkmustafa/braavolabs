/**
 * BRA-093: a connection stored BEFORE the https-only rule (base_url starting
 * with http://) is not deleted or rewritten. The next poll turns it into
 * status=ERROR with the explanatory message, sends nothing over the network,
 * and the poller carries on with the next connection.
 *
 * Real adapters, real SSRF guard; the database, DNS and both transports are
 * mocked (hermetic, no sockets).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  update: vi.fn(), del: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(), decrypt: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({ prisma: {
  externalConnection: { update: m.update, delete: m.del, deleteMany: m.deleteMany },
  externalRun: { upsert: m.upsert },
} }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/encryption", () => ({ decrypt: m.decrypt }));
const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dns.lookup }));
const https = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ request: https.request }));
const http = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:http", () => ({ request: http.request }));

import { HTTP_NOT_ALLOWED_MESSAGE } from "../adapters/types";
import { pollConnection } from "../poller";

function connection(id: string, platform: string, baseUrl: string) {
  return { id, tenantId: "tenant-fixture", platform, baseUrl,
    encryptedCredentials: "synthetic", cursor: null, enabled: true, pollIntervalSec: 3600, lastPolledAt: null };
}

beforeEach(() => {
  delete process.env.EXTERNAL_ALLOW_INSECURE_HTTP;
  m.update.mockResolvedValue({});
  m.upsert.mockResolvedValue({});
  m.decrypt.mockReturnValue("SYNTHETIC-KEY");
  dns.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});
afterEach(() => {
  vi.clearAllMocks();
  dns.lookup.mockReset();
  https.request.mockReset();
  http.request.mockReset();
});

describe("an http:// connection stored before the https-only rule", () => {
  for (const platform of ["N8N", "MAKE", "GENERIC", "ZAPIER"]) {
    it(`${platform}: next poll writes ERROR + the explanatory message, deletes nothing, sends nothing`, async () => {
      await pollConnection(connection(`c-${platform}`, platform, "http://automation.example.com/api/v2/scenarios/1/logs"));

      expect(m.update).toHaveBeenCalledTimes(1);
      expect(m.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: `c-${platform}` },
        data: expect.objectContaining({ status: "ERROR", lastError: HTTP_NOT_ALLOWED_MESSAGE }),
      }));
      // The record and its credentials stay; the message never carries the key.
      expect(m.del).not.toHaveBeenCalled();
      expect(m.deleteMany).not.toHaveBeenCalled();
      expect(JSON.stringify(m.update.mock.calls)).not.toContain("SYNTHETIC-KEY");
      // The API key never reaches a socket and no DNS lookup is spent.
      expect(http.request).not.toHaveBeenCalled();
      expect(https.request).not.toHaveBeenCalled();
      expect(dns.lookup).not.toHaveBeenCalled();
    });
  }

  it("a loopback http:// record is still ERROR while the dev flag is off (the default)", async () => {
    await pollConnection(connection("c-loop", "N8N", "http://127.0.0.1:5678"));
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "ERROR", lastError: HTTP_NOT_ALLOWED_MESSAGE }),
    }));
    expect(http.request).not.toHaveBeenCalled();
  });

  it("the poller promise resolves (never throws into the tick loop), so the next connection is polled", async () => {
    await expect(pollConnection(connection("c-first", "N8N", "http://automation.example.com"))).resolves.toBeUndefined();
    await expect(pollConnection(connection("c-second", "N8N", "http://other.example.com"))).resolves.toBeUndefined();
    expect(m.update).toHaveBeenCalledTimes(2);
  });
});
