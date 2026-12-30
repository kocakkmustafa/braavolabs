/** Ending everything a customer pays: "ended" only when Stripe proves it. The real SDK runs against a small fake of Stripe's HTTP. */
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { beforeEach, expect, it, vi } from "vitest";
import { endSubscriptions } from "../billing";

let subscriptions: Map<string, string>; // id -> status; an id that is not here is unknown to Stripe
let sessions: Map<string, string>;
let customerKnown: boolean;
let fail: (line: string) => "down" | "refused" | "hang" | undefined;
const asked: string[] = [];
const options: { timeout: number }[] = [];

const RUNNING = ["active", "trialing", "past_due", "incomplete", "unpaid", "paused"];
const object = (id: string, status: string | undefined, kind: string) => ({ id, object: kind, status });
const reply = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { "stripe-should-retry": "true" } });
const missing = (what: string) => reply({ error: { type: "invalid_request_error", code: "resource_missing", message: `No such ${what}: 'x'` } }, 404);
const list = (rows: object[], url: string) => reply({ object: "list", url, has_more: false, data: rows });

vi.spyOn(Stripe, "createNodeHttpClient").mockImplementation(() => {
  const client = Stripe.createFetchHttpClient(async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const line = `${init?.method ?? "GET"} ${url.pathname}`;
    asked.push(line + (init?.method === "DELETE" ? url.search : ""));
    const broken = fail(line);
    if (broken === "hang") return new Promise<Response>((_, reject) => { init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))); });
    if (broken) return reply({ error: { type: "api_error", message: "down" } }, 500);
    const [, , resource, id, action] = url.pathname.split("/");
    if (resource === "checkout") {
      if (action && url.pathname.endsWith("/expire")) { sessions.set(action, "expired"); return reply(object(action, "expired", "checkout.session")); }
      if (!customerKnown) return missing("customer");
      return list([...sessions].filter(([, s]) => s === url.searchParams.get("status")).map(([i, s]) => object(i, s, "checkout.session")), url.pathname);
    }
    if (!id) {
      if (!customerKnown) return missing("customer");
      return list([...subscriptions].filter(([, s]) => s !== "canceled").map(([i, s]) => object(i, s, "subscription")), url.pathname);
    }
    const status = subscriptions.get(id);
    if (!status || (init?.method === "DELETE" && !RUNNING.includes(status))) return missing("subscription");
    if (init?.method === "DELETE") subscriptions.set(id, "canceled");
    return reply(object(id, subscriptions.get(id), "subscription"));
  });
  const send = client.makeRequest.bind(client);
  client.makeRequest = (...args) => {
    options.push({ timeout: args[7] });
    if (fail(`${args[3]} ${args[2]}`.split("?")[0]!) === "refused") return Promise.reject(Object.assign(new Error("denied"), { name: "EgressDeniedError" }));
    return send(...args);
  };
  return client;
});

const end = (ids: { subscriptionId?: string | null; customerId?: string | null } = {}) =>
  endSubscriptions({ secretKey: randomUUID(), webhookSecret: "" }, { subscriptionId: "sub_1", customerId: "cus_1", ...ids });
const cancels = () => asked.filter(l => l.startsWith("DELETE"));

beforeEach(() => {
  subscriptions = new Map([["sub_1", "active"]]);
  sessions = new Map();
  customerKnown = true;
  fail = () => undefined;
  asked.length = 0; options.length = 0;
});

it.each(RUNNING)("ends a subscription that is %s at once, without a credit or a last invoice", async (status) => {
  subscriptions.set("sub_1", status);
  expect(await end()).toBe("ended");
  expect(subscriptions.get("sub_1")).toBe("canceled");
  expect(cancels()).toEqual(["DELETE /v1/subscriptions/sub_1?invoice_now=false&prorate=false"]);
});

it("can be repeated: an ended subscription is not ended again", async () => {
  expect(await end()).toBe("ended");
  expect(await end()).toBe("ended");
  expect(cancels()).toHaveLength(1);
  // Stripe no longer has the id, but knows the customer, who pays nothing.
  subscriptions.clear();
  expect(await end()).toBe("ended");
  expect(cancels()).toHaveLength(1);
});

it("ends every subscription of the customer, also one we never recorded", async () => {
  subscriptions.set("sub_2", "trialing").set("sub_3", "past_due");
  expect(await end({ subscriptionId: null })).toBe("ended");
  expect([...subscriptions.values()]).toEqual(["canceled", "canceled", "canceled"]);
});

it("closes an open checkout page before it looks, so none can start a subscription afterwards", async () => {
  subscriptions.clear();
  sessions.set("cs_1", "open").set("cs_2", "complete").set("cs_3", "open");
  expect(await end({ subscriptionId: null })).toBe("ended");
  expect([...sessions.values()]).toEqual(["expired", "complete", "expired"]);
  expect(asked.at(-1)).toBe("GET /v1/subscriptions");
});

it("without a customer on record it ends the one subscription", async () => {
  expect(await end({ customerId: null })).toBe("ended");
  expect(subscriptions.get("sub_1")).toBe("canceled");
});

it("a subscription somebody else ends in the same moment counts as ended", async () => {
  fail = (line) => { if (line.startsWith("DELETE")) subscriptions.set("sub_1", "canceled"); return undefined; };
  expect(await end()).toBe("ended");
});

it("ids that Stripe does not know prove nothing", async () => {
  subscriptions.clear();
  customerKnown = false;
  expect(await end()).toBe("unknown");
  expect(await end({ customerId: null })).toBe("unknown");
});

it.each(["GET /v1/checkout/sessions", "GET /v1/subscriptions/sub_1", "DELETE /v1/subscriptions/sub_1"])("no answer to %s is never called ended, and is not repeated at once", async (line) => {
  fail = (l) => l === line ? "down" : undefined;
  expect(await end()).toBe("unread");
  expect(asked.filter(l => l.startsWith(line))).toHaveLength(1);
  expect(subscriptions.get("sub_1")).toBe("active");
  fail = () => undefined;
  expect(await end()).toBe("ended");
});

it("waits for no request longer than ten seconds", async () => {
  sessions.set("cs_1", "open");
  await end();
  expect(options.length).toBeGreaterThan(4);
  expect(new Set(options.map(o => o.timeout))).toEqual(new Set([10_000]));
});

it("a refusal of our own outbound rules is told apart", async () => {
  fail = (line) => line.startsWith("DELETE") ? "refused" : undefined;
  await expect(end()).rejects.toMatchObject({ detail: { name: "EgressDeniedError" } });
  expect(subscriptions.get("sub_1")).toBe("active");
});
