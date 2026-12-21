import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHash } from "node:crypto";

vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (req: { auth?: unknown; headers: Record<string, string> }, res: { sendStatus(n: number): void }, next: () => void) => {
    if (req.headers["x-test-user"] !== "u") return res.sendStatus(401);
    req.auth = { tenantId: "tenant-a", userId: "11111111-1111-4111-8111-111111111111" };
    next();
  },
}));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _r: unknown, n: () => void) => n() }));
vi.mock("../../run/executor-dispatch", () => ({ executorContractEnabled: () => process.env.EXECUTOR_CONTRACT === "true" }));

const { codingCompletionRouter } = await import("../router");
const { completionKey, completionStatement } = await import("../contract");
const { memoryStore } = await import("./memory-store");

const actor = { tenantId: "tenant-a", userId: "11111111-1111-4111-8111-111111111111" };
const pc = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const mem = memoryStore(() => Date.now());
let store: typeof mem.store | null = mem.store;
let server: Server;
let base = "";
let sign: (s: string) => Promise<string>;

beforeAll(async () => {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  mem.enroll(actor, pc, "k1", Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex"));
  sign = async s => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k.privateKey,
    new TextEncoder().encode(s))).toString("base64url");
  const app = express();
  app.use(express.json());
  app.use("/c", codingCompletionRouter(() => store));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/c`;
});
afterAll(() => { server.close(); });
afterEach(() => {
  delete process.env.EXECUTOR_CONTRACT;
  delete process.env.CODING_COMPLETION_RECEIPTS;
  store = mem.store;
});

const post = (path: string, body: unknown, user = "u") => fetch(base + path, {
  method: "POST", headers: { "content-type": "application/json", "x-test-user": user }, body: JSON.stringify(body) });
const on = () => { process.env.EXECUTOR_CONTRACT = "true"; process.env.CODING_COMPLETION_RECEIPTS = "true"; };

describe("coding completion router", () => {
  it("is 404 while the flag or the executor contract is off, or no store is configured", async () => {
    expect((await post("/lookup", { key: "x" })).status).toBe(404);
    process.env.CODING_COMPLETION_RECEIPTS = "true";
    expect((await post("/lookup", { key: "x" })).status).toBe(404);
    on();
    store = null;
    expect((await post("/lookup", { key: "x" })).status).toBe(404);
  });

  it("requires the access token", async () => {
    on();
    expect((await post("/lookup", { key: "x" }, "nobody")).status).toBe(401);
  });

  it("attests, looks up and delivers once over HTTP", async () => {
    on();
    const key = completionKey({ account: actor.userId, device: pc, run: "r1", attempt: "a1" });
    const now = Date.now();
    const a = { key, outcome: "completed" as const, workHash: createHash("sha256").update("x").digest("hex"),
      computerId: pc, keyId: "k1", issuedAtMs: now };
    const attested = await post("/attestations", { ...a, signature: await sign(completionStatement.attest(actor, a)) });
    expect(attested.status).toBe(201);
    expect(attested.headers.get("cache-control")).toBe("private, no-store");
    const l = { key, computerId: pc, keyId: "k1", issuedAtMs: Date.now() };
    const lookupBody = { ...l, signature: await sign(completionStatement.lookup(actor, l)) };
    expect((await post("/lookup", { key })).status).toBe(204);
    const found = await post("/lookup", lookupBody);
    expect(found.status).toBe(200);
    const receipt = (await found.json()) as { kind: string; key: string; receipt: string };
    expect(receipt.kind).toBe("coding.completed.v1");
    const d = { key, receipt: receipt.receipt, computerId: pc, keyId: "k1", issuedAtMs: Date.now() };
    const body = { ...d, signature: await sign(completionStatement.deliver(actor, d)) };
    const ack = await post("/deliveries", body);
    expect(ack.status).toBe(200);
    expect(await ack.json()).toEqual({ kind: "coding.delivered.v1", key, receipt: receipt.receipt });
    expect((await post("/deliveries", body)).status).toBe(409);
    expect((await post("/lookup", lookupBody)).status).toBe(204);
    expect((await post("/attestations", { bad: true })).status).toBe(409);
  });
});
