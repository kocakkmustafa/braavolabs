/** ONY-09: an outbound call the egress rules refused before sending does not use up the hourly limit. */
import { beforeEach, expect, it, vi } from "vitest";

const { place, slots } = vi.hoisted(() => ({ place: vi.fn(), slots: new Set<string>() }));
vi.mock("../../../lib/db", () => ({ prisma: {
  voiceAgent: { findFirst: async () => ({ id: "va", provider: "VAPI", isActive: true, outboundPerHour: 1, phoneNumber: null, company: {} }) },
  voiceCall: { create: async () => ({ id: "call" }) },
  activityLog: { create: async () => ({}) },
} }));
vi.mock("../../../lib/redis", () => ({ redis: {
  eval: async (_s: string, _n: number, _k: string, _from: number, limit: number, _now: number, m: string) => slots.size < limit ? (slots.add(m), 1) : 0,
  zrem: async (_k: string, m: string) => { slots.delete(m); },
} }));
vi.mock("../../../lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock("../providers/vapi", () => ({ vapiAdapter: { placeOutboundCall: place } }));

import { deniedBeforeSend } from "../../../lib/egress-rules";
import { placeOutboundCall } from "../voice.service";

beforeEach(() => {
  vi.stubEnv("VOICE_AGENT_ENABLED", "true");
  vi.stubEnv("VOICE_AI_DISCLOSURE_TEXT", "This is an automated AI assistant calling.");
  vi.stubEnv("VOICE_CALL_WINDOW", "00:00-24:00"); // every minute of the day: "23:59" as the end leaves the last one out
  slots.clear();
});

it("gives the slot back only for a refusal before sending", async () => {
  const call = () => placeOutboundCall({ tenantId: "t", voiceAgentId: "va", calleeNumber: "+14155550101", prompt: "p" } as never);
  place.mockRejectedValueOnce(deniedBeforeSend(new Error("denied")));
  await expect(call()).rejects.toThrow("denied");
  expect(slots.size).toBe(0);
  place.mockRejectedValueOnce(new Error("lost"));
  await expect(call()).rejects.toMatchObject({ code: "CALL_UNCONFIRMED" });
  expect(slots.size).toBe(1);
  await expect(call()).rejects.toMatchObject({ statusCode: 429 });
});

it.each(["ECONNREFUSED", "ENOTFOUND"])("%s: no call was placed, and the slot comes back", async (code) => {
  const call = () => placeOutboundCall({ tenantId: "t", voiceAgentId: "va", calleeNumber: "+14155550101", prompt: "p" } as never);
  place.mockRejectedValueOnce(new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code }) }));
  await expect(call()).rejects.toMatchObject({ statusCode: 503, message: expect.stringMatching(/no call was placed/i) });
  expect(slots.size).toBe(0);
});

it.each([["connect", 503], ["read", 502]])("EHOSTUNREACH of %s is told as %i", async (syscall, statusCode) => {
  place.mockRejectedValueOnce(new TypeError("fetch failed", { cause: Object.assign(new Error("host"), { code: "EHOSTUNREACH", syscall }) }));
  await expect(placeOutboundCall({ tenantId: "t", voiceAgentId: "va", calleeNumber: "+14155550101", prompt: "p" } as never)).rejects.toMatchObject({ statusCode });
});

it("a connection lost on the way stays unconfirmed", async () => {
  const call = () => placeOutboundCall({ tenantId: "t", voiceAgentId: "va", calleeNumber: "+14155550101", prompt: "p" } as never);
  place.mockRejectedValueOnce(new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }));
  await expect(call()).rejects.toMatchObject({ code: "CALL_UNCONFIRMED" });
  expect(slots.size).toBe(1);
});
