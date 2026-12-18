import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * BRA-301 r2 (K3, K4): the body bound of the Apple notify endpoint, proven on the REAL app, the one index.ts
 * builds (stub the listener and the unrelated database startup check). No source-text order check:
 * a request is sent and the answer is read.
 *
 * Every spelling that reaches the notify handler must meet the route's own small parser (128 kb), not the global
 * 1 MB one: the canonical path, a doubled slash (Express still routes it), a trailing slash, other letter case.
 */
// No database in this parser suite. The real role check runs in pairing-executor.db.test.
vi.mock("../../../../lib/pairing-bootstrap", () => ({ bootstrapPairing: async () => null }));
vi.hoisted(() => {
  process.env.DATABASE_URL = "postgresql://u:p@127.0.0.1:1/x";
  process.env.JWT_SECRET = "j".repeat(40);
  process.env.ENCRYPTION_KEY = "e".repeat(40);
});

let server: http.Server;
let baseUrl: string;
let rejected: ReturnType<typeof vi.fn>;
// Without a MeterProvider the OTel noop meter hands every createCounter() the SAME object, so this spy also sees
// other counters' calls (e.g. the generic 4xx counter, labelled status/route). Apple calls are told apart by their
// `reason` label.
const appleRejections = () => rejected.mock.calls.filter((c) => c[1] && "reason" in (c[1] as object));

beforeAll(async () => {
  let captured: express.Express | undefined;
  vi.spyOn(express.application, "listen").mockImplementation(function (this: express.Express) {
    captured = this;
    return { close() {} } as unknown as http.Server;
  });
  const telemetry = await import("../../../../lib/telemetry");
  rejected = vi.spyOn(telemetry.appleNotifyRejectedCounter, "add").mockImplementation(() => undefined) as unknown as ReturnType<typeof vi.fn>;
  const { startup } = await import("../../../../index");
  await startup;
  server = http.createServer(captured!);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const big = JSON.stringify({ signedPayload: "a".repeat(200_000) });
const send = (path: string, body = big) =>
  fetch(baseUrl + path, { method: "POST", headers: { "Content-Type": "application/json" }, body });

describe("Apple notify body bound on the real app (BRA-301 K3/K4)", () => {
  it.each([
    "/api/v1/billing/iap/apple/notify",
    "/api/v1/billing/iap//apple/notify",
    "/api/v1//billing/iap/apple/notify",
    "/api/v1/billing/iap/apple/notify/",
    "/api/v1/billing/iap/Apple/Notify",
    "/api/v1/billing/iap/apple/notify?x=1",
  ])("200 KB to %s is refused by the route parser with the route's own 413", async (path) => {
    rejected.mockClear();
    const res = await send(path);
    expect(res.status).toBe(413);
    const body = (await res.json()) as { ok?: boolean; reason?: string };
    expect(body).toMatchObject({ ok: false, reason: "payload-too-large" });
    expect(JSON.stringify(body)).not.toMatch(/1\s?MB/i);
    expect(rejected).toHaveBeenCalledWith(1, { reason: "body_too_large" });
  });

  it("another route keeps the global 1 MB limit: the same body is not refused by the Apple parser", async () => {
    rejected.mockClear();
    const res = await send("/api/v1/does-not-exist");
    expect(res.status).not.toBe(413);
    expect(appleRejections()).toEqual([]);
  });

  // Proof that a spelling REACHES the handler (not just that the parser did not refuse it): a 100 KB body without a
  // signedPayload is read by the Apple parser and answered by the handler's own "missing" branch.
  it.each([
    "/api/v1/billing/iap/apple/notify",
    "/api/v1/billing/iap//apple/notify",
  ])("a 100 KB body to %s is read by the Apple parser and reaches the handler (answered by the handler, not by 413)", async (path) => {
    rejected.mockClear();
    const res = await send(path, JSON.stringify({ pad: "x".repeat(100_000) }));
    const text = await res.text();
    expect(res.status).not.toBe(413);
    expect(appleRejections()).toEqual([]);
    expect(JSON.parse(text)).toEqual({ error: "missing signedPayload" }); // the handler's own answer (flag off: the old route)
  });
});

it("rejects cleartext pairing credentials before routing or JSON parsing", async () => {
  for (const path of ["/api/v1/auth/pairing-session", "/api/v1//auth/pairing-session",
    "/api/v1/auth//pairing-session", "/api/v1/device-pairing/v1/issue"]) {
    const response = await send(path, big);
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
  }
});
