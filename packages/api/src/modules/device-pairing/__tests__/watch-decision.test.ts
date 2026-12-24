/**
 * MOB-12: pure parts and the OFF gate of the Watch decision routes (no DB).
 * The DB path is __tests__/db/watch-decision.db.test.ts (real aicos_pairing).
 */
import express from "express";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: async () => { throw new Error("no db"); } }));

import { envelopeSchema, verifyWatchSignature, watchDecisionsEnabled, watchInput, watchMay, type WatchGrant } from "../watch-decision";
import { enrollmentInput, possessionInput, verifyEnrollment, WATCH_ENROLLMENT_MS } from "../watch-enrollment";

const grant: WatchGrant = {
  grantId: "wg1_00000000-0000-4000-8000-000000000001",
  approvalId: "p16_00000000-0000-4000-8000-000000000002",
  tenantId: "tenant-1",
  userId: "user-1",
  watchDeviceId: "watch:" + "a".repeat(32),
  watchKeyId: "wkey:" + "b".repeat(32),
  actionHash: "v1:" + "c".repeat(64),
  nonce: "n".repeat(32),
  expiresAtMs: 1_766_000_000_000,
};

afterEach(() => { vi.unstubAllEnvs(); });

describe("watchInput", () => {
  it("is the exact mobile signing input", () => {
    expect(watchInput(grant, "APPROVED")).toBe(
      '["braavo.watch-decision",1,"ES256","tenant-1","user-1","watch:' + "a".repeat(32) + '","wkey:' + "b".repeat(32) +
      '","wg1_00000000-0000-4000-8000-000000000001","p16_00000000-0000-4000-8000-000000000002","v1:' + "c".repeat(64) +
      '","' + "n".repeat(32) + '",1766000000000,"APPROVED"]');
  });
});

describe("verifyWatchSignature", () => {
  it("accepts only the Watch key's ES256 signature over the exact input", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const pub = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
    const input = watchInput(grant, "REJECTED");
    const sign = async (k: CryptoKeyPair, text: string) => Buffer.from(await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, k.privateKey, new TextEncoder().encode(text))).toString("base64url");
    const sig = await sign(pair, input);
    expect(await verifyWatchSignature(pub, input, sig)).toBe(true);
    expect(await verifyWatchSignature(pub, watchInput(grant, "APPROVED"), sig)).toBe(false);
    expect(await verifyWatchSignature(pub, input, await sign(other, input))).toBe(false);
    expect(await verifyWatchSignature("04" + "7".repeat(128), input, sig)).toBe(false);
    expect(await verifyWatchSignature(pub, input, sig.slice(0, 85))).toBe(false);
  });
});

describe("Watch enrolment", () => {
  const enrolment = { tenantId: "tenant-1", userId: "user-1", phoneDeviceId: "phone:" + "1".repeat(32), phoneKeyId: "key:" + "2".repeat(32),
    watchDeviceId: grant.watchDeviceId, watchKeyId: grant.watchKeyId, publicKey: "04" + "a1".repeat(64), validForSec: 86_400,
    expiresAtMs: 1_766_000_000_000 };
  const ids = '"tenant-1","user-1","phone:' + "1".repeat(32) + '","key:' + "2".repeat(32) + '","watch:' + "a".repeat(32) +
    '","wkey:' + "b".repeat(32) + '","04' + "a1".repeat(64) + '"';
  it("signs the exact mobile inputs", () => {
    expect(enrollmentInput(enrolment)).toBe('["braavo.watch-enrollment",1,"ES256",' + ids + ",86400,1766000000000]");
    expect(possessionInput(enrolment)).toBe('["braavo.watch-possession",1,"ES256",' + ids + ",1766000000000]");
  });
  it("needs both keys, the same facts and the short window", async () => {
    const make = async () => {
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      return { hex: Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex"),
        sign: async (text: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey,
          new TextEncoder().encode(text))).toString("base64url") };
    };
    const [phone, watch] = [await make(), await make()];
    const e = { ...enrolment, publicKey: watch.hex };
    const good = { phoneSignature: await phone.sign(enrollmentInput(e)), watchSignature: await watch.sign(possessionInput(e)) };
    const now = e.expiresAtMs - 1_000;
    expect(await verifyEnrollment(e, phone.hex, good, now)).toBe(true);
    expect(await verifyEnrollment(e, phone.hex, good, e.expiresAtMs)).toBe(false);
    expect(await verifyEnrollment(e, phone.hex, good, e.expiresAtMs - WATCH_ENROLLMENT_MS - 1)).toBe(false);
    expect(await verifyEnrollment(e, watch.hex, good, now)).toBe(false);
    for (const other of [{ validForSec: 86_401 }, { userId: "user-2" }, { phoneKeyId: "key:x" }, { watchKeyId: "wkey:x" }])
      expect(await verifyEnrollment({ ...e, ...other }, phone.hex, good, now)).toBe(false);
    // Neither key's other signature stands in for the missing one.
    expect(await verifyEnrollment(e, phone.hex, { ...good, watchSignature: await phone.sign(possessionInput(e)) }, now)).toBe(false);
    expect(await verifyEnrollment(e, phone.hex, { ...good, phoneSignature: await phone.sign(possessionInput(e)) }, now)).toBe(false);
  });
});

describe("watchMay", () => {
  const plain = { toolName: "pipeline.step.review.v1", input: {} };
  it("refuses everywhere but where the phone's own signature is copied", () => {
    expect(watchMay(plain, "REJECTED")).toBe(true);
    for (const toolName of ["site.permission.v1", "external_control.n8n.v1", undefined])
      expect(watchMay({ toolName, input: {} }, "REJECTED")).toBe(false);
  });
  it("allows only with WATCH_APPROVALS and only what a wrist can show", () => {
    expect(watchMay(plain, "APPROVED")).toBe(false);
    vi.stubEnv("WATCH_APPROVALS", "true");
    expect(watchMay(plain, "APPROVED")).toBe(true);
    expect(watchMay({ toolName: "run.executor.effect.v1", input: {} }, "APPROVED")).toBe(true);
    expect(watchMay({ toolName: "run.executor.effect.v1", input: { review: {} } }, "APPROVED")).toBe(false);
    expect(watchMay({ toolName: "computer.click.v1", input: {} }, "APPROVED")).toBe(false);
    expect(watchMay({ toolName: "site.permission.v1", input: {} }, "APPROVED")).toBe(false);
  });
});

describe("envelopeSchema", () => {
  const envelope = { protocol: "braavo.watch-decision", version: 1, algorithm: "ES256",
    payload: { ...grant, decision: "APPROVED" }, signature: "A".repeat(86) };
  it("takes the mobile relay envelope", () => {
    expect(envelopeSchema.safeParse(envelope).success).toBe(true);
  });
  it("refuses phone proof or any extra field", () => {
    expect(envelopeSchema.safeParse({ ...envelope, handle: "x" }).success).toBe(false);
    expect(envelopeSchema.safeParse({ ...envelope, payload: { ...envelope.payload, phoneSignature: "x" } }).success).toBe(false);
    expect(envelopeSchema.safeParse({ ...envelope, protocol: "braavo.signed-approval" }).success).toBe(false);
    expect(envelopeSchema.safeParse({ ...envelope, payload: { ...envelope.payload, watchKeyId: "key:" + "b".repeat(32) } }).success)
      .toBe(false);
  });
});

describe("watch decision routes", () => {
  it("do not exist while WATCH_DECISIONS is off", async () => {
    expect(watchDecisionsEnabled({})).toBe(false);
    expect(watchDecisionsEnabled({ WATCH_DECISIONS: "1" })).toBe(false);
    const { watchDecisionRouter } = await import("../watch-router");
    const app = express();
    app.use("/w", express.json(), watchDecisionRouter());
    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/w`;
      for (const path of ["/keys", "/keys/revoke", "/grants", "/decisions", "/receipt"]) {
        const res = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        expect(res.status).toBe(404);
      }
    } finally {
      server.close();
    }
  });
});
