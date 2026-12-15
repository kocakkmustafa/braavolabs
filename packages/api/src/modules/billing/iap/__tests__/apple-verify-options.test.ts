/**
 * BRA-297a — the two options `verifyAppleReceipt` got for the periodic re-verification, and how Apple's failures map
 * to the error classes the sweeper relies on (no network: fetch and the signature check are mocked).
 *
 *  - default call (no options): byte-identical to before: payloads are only decoded, no signal, no bundleId on the result;
 *  - { timeoutMs }: the fetch carries an AbortSignal; a timeout surfaces as an error WITHOUT a status (transient for the sweeper);
 *  - { verifySignature }: both signed blobs go through verifyAppleJws; the signed bundle id is returned;
 *    a failed signature is AppError 502 and never a result;
 *  - 429 / 5xx → 502 (transient); 404 on production AND sandbox → 404 (permanent per row);
 *    a product change (transaction of another product) → 400 (permanent per row).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("jsonwebtoken", () => ({ default: { sign: vi.fn(() => "local-server-api-jwt") } }));
vi.mock("../../../../config/env", () => ({
  env: {
    APPLE_ISSUER_ID: "test-placeholder",
    APPLE_KEY_ID: "test-placeholder",
    APPLE_PRIVATE_KEY: "test-placeholder",
    APPLE_BUNDLE_ID: "com.braavolabs.mobile",
    APPLE_SHARED_SECRET: "",
  },
}));
vi.mock("../../../../lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const verifyJwsMock = vi.hoisted(() => vi.fn());
vi.mock("../jws", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../jws")>();
  return { ...actual, verifyAppleJws: (...a: unknown[]) => verifyJwsMock(...a) };
});

import { verifyAppleReceipt, verifyOwnedAppleSubscription } from "../apple";
import { JwsVerificationError } from "../jws";

const PRODUCT = "com.braavolabs.individual.monthly";
const END = new Date("2026-11-01T00:00:00.000Z");
const jws = (payload: object) => `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.test-placeholder`;
const txPayload = (over: Record<string, unknown> = {}) => ({
  originalTransactionId: "test-otx",
  productId: PRODUCT,
  bundleId: "com.braavolabs.mobile",
  environment: "Production",
  originalPurchaseDate: new Date("2026-08-01T00:00:00Z").getTime(),
  purchaseDate: new Date("2026-09-01T00:00:00Z").getTime(),
  expiresDate: END.getTime(),
  ...over,
});
const body = (tx: object) => ({
  data: [
    {
      subscriptionGroupIdentifier: "test-group",
      lastTransactions: [{ originalTransactionId: "test-otx", status: 1, signedTransactionInfo: jws(tx), signedRenewalInfo: jws({ autoRenewStatus: 1 }) }],
    },
  ],
});
const ok = (b: object) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
const stub = (...responses: Array<Response | Error>) => {
  const fetchMock = vi.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra fetch");
    if (next instanceof Error) throw next;
    return next;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

beforeEach(() => {
  verifyJwsMock.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("default call is unchanged", () => {
  it("only decodes (no signature check), sends no abort signal, and returns no bundleId", async () => {
    const fetchMock = stub(ok(body(txPayload())));
    const r = await verifyAppleReceipt("test-otx", PRODUCT);
    expect(verifyJwsMock).not.toHaveBeenCalled();
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBeUndefined();
    expect(r.status).toBe("active"); // Apple status code 1
    expect("bundleId" in r).toBe(false);
  });
});

describe("{ timeoutMs, verifySignature }", () => {
  it("passes an AbortSignal and verifies BOTH signed blobs; the signed bundle id is returned", async () => {
    const fetchMock = stub(ok(body(txPayload())));
    verifyJwsMock.mockImplementation(async (blob: string) => JSON.parse(Buffer.from(blob.split(".")[1], "base64url").toString()));
    const r = await verifyAppleReceipt("test-otx", PRODUCT, { timeoutMs: 10_000, verifySignature: true });
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(verifyJwsMock).toHaveBeenCalledTimes(2);
    expect(r.bundleId).toBe("com.braavolabs.mobile");
    expect(r.originalTransactionId).toBe("test-otx");
  });

  it("a failed signature is AppError 502 and never a result", async () => {
    stub(ok(body(txPayload())));
    verifyJwsMock.mockRejectedValue(new JwsVerificationError("bad chain"));
    await expect(verifyAppleReceipt("test-otx", PRODUCT, { verifySignature: true })).rejects.toMatchObject({ statusCode: 502 });
  });

  it("without verifySignature the bundle id is not reported even when the payload has one", async () => {
    stub(ok(body(txPayload())));
    const r = await verifyAppleReceipt("test-otx", PRODUCT, { timeoutMs: 10_000 });
    expect("bundleId" in r).toBe(false);
  });

  it("a timeout surfaces as an error without an HTTP status (transient for the sweeper)", async () => {
    stub(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
    const err = await verifyAppleReceipt("test-otx", PRODUCT, { timeoutMs: 5 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { statusCode?: unknown }).statusCode).toBeUndefined();
  });
});

describe("failure mapping the sweeper classifies on", () => {
  it.each([429, 500, 503])("Apple %i → AppError 502", async (status) => {
    stub(new Response("", { status }));
    await expect(verifyAppleReceipt("test-otx", PRODUCT, { verifySignature: true })).rejects.toMatchObject({ statusCode: 502 });
  });

  it("404 on production and 404 on sandbox → AppError 404 (no record)", async () => {
    stub(new Response("", { status: 404 }), new Response("", { status: 404 }));
    await expect(verifyAppleReceipt("test-otx", PRODUCT, { verifySignature: true })).rejects.toMatchObject({ statusCode: 404 });
  });

  it("a transaction of another product (product change) → AppError 400", async () => {
    stub(ok(body(txPayload({ productId: "com.braavolabs.team.monthly" }))));
    verifyJwsMock.mockImplementation(async (blob: string) => JSON.parse(Buffer.from(blob.split(".")[1], "base64url").toString()));
    await expect(verifyAppleReceipt("test-otx", PRODUCT, { verifySignature: true })).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("BRA-298 signed production restore", () => {
  const chain = "1023";
  const future = Date.now() + 86400000;
  const tx = txPayload({ originalTransactionId: chain, expiresDate: future });
  const renewal = { originalTransactionId: chain, environment: "Production", productId: PRODUCT, autoRenewStatus: 1 };
  const entry = { originalTransactionId: chain, status: 1, signedTransactionInfo: "tx", signedRenewalInfo: "renewal" };
  const response = (...items: (typeof entry)[]) => ok({ data: items.map(item => ({ lastTransactions: [item] })) });
  const restore = () => verifyOwnedAppleSubscription(chain, PRODUCT);

  it("selects exactly the requested chain and verifies both signatures", async () => {
    const fetchMock = stub(response({ ...entry, originalTransactionId: "555" }, entry));
    verifyJwsMock.mockResolvedValueOnce(tx).mockResolvedValueOnce(renewal);
    expect(await restore()).toMatchObject({ originalTransactionId: chain, status: "active", storeEnvironment: "production", expiresAt: new Date(future) });
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("api.storekit.itunes.apple.com/"), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(verifyJwsMock.mock.calls.map(([value]) => value)).toEqual(["tx", "renewal"]);
  });

  it("does not try Sandbox after a Production miss", async () => {
    const fetchMock = stub(new Response(null, { status: 404 }));
    expect(await restore()).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([[], [entry, entry], [{ ...entry, status: 4 }], [{ ...entry, originalTransactionId: "555" }]].map(entries => ({ entries })))(
    "skips missing, ambiguous or inactive chains %#", async ({ entries }) => {
      stub(response(...entries));
      expect(await restore()).toBeNull();
      expect(verifyJwsMock).not.toHaveBeenCalled();
    });

  it.each([
    { environment: undefined }, { environment: "Sandbox" }, { bundleId: "other" },
    { originalTransactionId: "999" }, { productId: "other" }, { revocationDate: 123 },
    { isUpgraded: true }, { expiresDate: 1 }, { expiresDate: NaN }, { expiresDate: 1e30 },
  ])("skips conflicting signed transactions %#", async (patch) => {
    stub(response(entry));
    verifyJwsMock.mockResolvedValueOnce({ ...tx, ...patch }).mockResolvedValueOnce(renewal);
    expect(await restore()).toBeNull();
  });

  it.each([{ originalTransactionId: "999" }, { environment: "Sandbox" }, { environment: undefined }, { productId: "other" }, { autoRenewStatus: 2 }])(
    "skips conflicting signed renewals %#", async (patch) => {
      stub(response(entry));
      verifyJwsMock.mockResolvedValueOnce(tx).mockResolvedValueOnce({ ...renewal, ...patch });
      expect(await restore()).toBeNull();
    });
});
