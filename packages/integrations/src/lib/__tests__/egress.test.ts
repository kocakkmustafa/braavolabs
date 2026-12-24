/**
 * BRA-504 / ONY-09 d: the Stripe and HubSpot SDKs send through their own HTTP
 * stacks. The real libraries run here; only https.request is replaced, and it
 * lands on a loopback server. No provider is contacted.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import https from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { cancelSubscription, createCheckoutSession, createCustomer, createCustomerPortalSession, getCustomer, getSubscription, getUsageSummary, reportUsage } from "../../stripe/billing";
import { isStripeEgressRefusal } from "../egress";
import { createHubSpotContact } from "../../hubspot/client";

const CHECK = Symbol.for("braavo.egressGuard.check");
const TENANT_CHECK = Symbol.for("braavo.egressGuard.tenantCheck");
const globals = globalThis as unknown as Record<symbol, unknown>;

type Reply = { status: number; headers?: Record<string, string>; body?: unknown };
let sent: Array<{ line: string; key: string | undefined; body: string }> = [];
let replies: Reply[] = [];
let checked: string[] = [];
let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      sent.push({
        line: `${req.method} ${req.headers["x-test-origin"] ?? "direct"}${req.url}`,
        key: req.headers["idempotency-key"] as string | undefined, body,
      });
      const r = replies.shift() ?? { status: 400, body: { error: { message: "no reply configured" } } };
      res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
      res.end(JSON.stringify(r.body ?? {}));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));

beforeEach(() => {
  sent = [];
  replies = [];
  checked = [];
  vi.stubEnv("EGRESS_RULES_ENFORCE", undefined);
  vi.spyOn(https, "request").mockImplementation(((options: any, cb: any) => {
    const headers = Object.fromEntries(Object.entries(options.headers ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : v]));
    const req = http.request({
      host: "127.0.0.1", port, path: options.path, method: options.method, agent: false,
      headers: { ...headers, host: "127.0.0.1", "x-test-origin": `https://${options.hostname ?? options.host}` } as http.OutgoingHttpHeaders,
    }, cb);
    // The Stripe client writes its body once the TLS handshake is reported.
    req.once("socket", (socket: Socket) => socket.once("connect", () => socket.emit("secureConnect")));
    return req;
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete globals[CHECK];
  delete globals[TENANT_CHECK];
});

const enforce = (allow: (url: string, method: string) => boolean) => {
  vi.stubEnv("EGRESS_RULES_ENFORCE", "true");
  globals[CHECK] = (url: string, method: string) => {
    checked.push(`${method} ${url}`);
    if (!allow(url, method)) throw Object.assign(new Error("denied by test rule"), { name: "EgressDeniedError" });
  };
  // The API's check for a tenant's own integration reads the database.
  globals[TENANT_CHECK] = async (url: string, method: string) => {
    await Promise.resolve();
    (globals[CHECK] as (url: string, method: string) => void)(url, method);
  };
};
const lines = () => sent.map(s => s.line);
const stripe = { secretKey: "synthetic", webhookSecret: "synthetic" };
const checkout = () => createCheckoutSession(stripe, "cus_1", "price_1", "https://app.example/ok", "https://app.example/no", 2);
const session = { status: 200, body: { url: "https://checkout.example/s" } };
const hubspot = () => createHubSpotContact({ accessToken: "synthetic", portalId: "1" }, { email: "a@example.invalid" });
const moved = () => ({ status: 307, headers: { location: `http://127.0.0.1:${port}/moved` } });

describe("Stripe SDK", () => {
  it.each(["OFF", "ON"])("%s: a retried checkout keeps its idempotency key and body", async (mode) => {
    if (mode === "ON") enforce(() => true);
    replies = [{ status: 500, body: { error: { message: "busy" } } }, session];
    await expect(checkout()).resolves.toBe("https://checkout.example/s");
    expect(lines()).toEqual(Array(2).fill("POST https://api.stripe.com/v1/checkout/sessions"));
    expect(sent[0]!.key).toMatch(/^stripe-node-retry-/);
    expect(sent[1]!.key).toBe(sent[0]!.key);
    expect(sent[1]!.body).toBe(sent[0]!.body);
    expect(sent[0]!.body).toContain("line_items[0][quantity]=2");
    // Each attempt is checked, so a toggle or rule change applies to the retry too.
    expect(checked).toEqual(mode === "ON" ? Array(2).fill("POST https://api.stripe.com:443/v1/checkout/sessions") : []);
  }, 20_000);

  it("OFF: the check is not consulted even when installed", async () => {
    const check = vi.fn(() => { throw new Error("must not run"); });
    globals[CHECK] = check;
    replies = [session];
    await checkout();
    expect(check).not.toHaveBeenCalled();
  });

  it("ON: a request without a rule is refused without a socket, and the call settles", async () => {
    enforce(() => false);
    await expect(checkout()).rejects.toMatchObject({ type: "StripeConnectionError", detail: { message: "denied by test rule" } });
    expect(https.request).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  }, 20_000);

  it("ON: refuses when no check is installed in the process", async () => {
    vi.stubEnv("EGRESS_RULES_ENFORCE", "true");
    await expect(checkout()).rejects.toMatchObject({ detail: { message: expect.stringContaining("not installed") } });
    await expect(hubspot()).rejects.toThrow("not installed");
    expect(https.request).not.toHaveBeenCalled();
  }, 20_000);

  it("a refused read is an error, an unknown id is still null", async () => {
    replies = [{ status: 404, body: { error: { type: "invalid_request_error", message: "No such subscription" } } }, { status: 404, body: { error: { message: "No such customer" } } }];
    await expect(getSubscription(stripe, "sub_1")).resolves.toBeNull();
    await expect(getCustomer(stripe, "cus_1")).resolves.toBeNull();
    enforce(() => false);
    for (const read of [() => getSubscription(stripe, "sub_1"), () => getCustomer(stripe, "cus_1")]) {
      const err = await read().then(() => undefined, (e: unknown) => e);
      expect(isStripeEgressRefusal(err)).toBe(true);
    }
    expect(sent).toHaveLength(2);
    for (const other of [undefined, null, new Error("x"), { detail: { name: "EgressDeniedError" } }]) expect(isStripeEgressRefusal(other)).toBe(false);
  }, 20_000);

  it("ON: a redirect is not followed", async () => {
    enforce(() => true);
    replies = [moved()];
    await checkout().catch(() => undefined);
    expect(lines()).toEqual(["POST https://api.stripe.com/v1/checkout/sessions"]);
  });

  it("ON: every call of the adapter presents its URL and method to the check", async () => {
    enforce(() => true);
    replies = Array.from({ length: 6 }, () => ({ status: 200, body: { id: "x", url: "u", data: [] } }));
    await createCustomer(stripe, "t", "n", "a@example.invalid");
    await getSubscription(stripe, "sub_1");
    await cancelSubscription(stripe, "sub_1");
    await reportUsage(stripe, "si_1", 1);
    await getUsageSummary(stripe, "si_1");
    await createCustomerPortalSession(stripe, "cus_1", "https://app.example");
    expect(checked).toEqual([
      "POST https://api.stripe.com:443/v1/customers",
      "GET https://api.stripe.com:443/v1/subscriptions/sub_1",
      "POST https://api.stripe.com:443/v1/subscriptions/sub_1",
      "POST https://api.stripe.com:443/v1/subscription_items/si_1/usage_records",
      "GET https://api.stripe.com:443/v1/subscription_items/si_1/usage_record_summaries?limit=1",
      "POST https://api.stripe.com:443/v1/billing_portal/sessions",
    ]);
  });
});

describe("HubSpot SDK", () => {
  const created = { status: 201, body: { id: "7", properties: {}, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" } };

  it("OFF: sends as before and follows a redirect", async () => {
    replies = [moved(), created];
    await expect(hubspot()).resolves.toBe("7");
    expect(lines()).toEqual(["POST https://api.hubapi.com/crm/v3/objects/contacts", "POST direct/moved"]);
  });

  it("ON: a request without a rule is refused without a socket", async () => {
    enforce(() => false);
    await expect(hubspot()).rejects.toThrow("denied by test rule");
    expect(checked).toEqual(["POST https://api.hubapi.com/crm/v3/objects/contacts"]);
    expect(https.request).not.toHaveBeenCalled();
  });

  it("ON: an allowed request leaves, a redirect is refused before the next socket", async () => {
    enforce(() => true);
    replies = [created];
    await expect(hubspot()).resolves.toBe("7");
    replies = [moved(), created];
    await expect(hubspot()).rejects.toThrow("Redirect refused by egress rules");
    expect(lines()).toEqual(Array(2).fill("POST https://api.hubapi.com/crm/v3/objects/contacts"));
  });
});
