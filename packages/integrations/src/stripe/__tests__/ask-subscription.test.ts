/** What a workspace pays at Stripe: "there is none" is only said when Stripe proves it. The real SDK runs; its HTTP is a fake. */
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { beforeEach, expect, it, vi } from "vitest";
import { askSubscription } from "../billing";

type Reply = { status: number; body: object };
let subscription: Reply;
let list: Reply;
const asked: string[] = [];
vi.spyOn(Stripe, "createNodeHttpClient").mockReturnValue(Stripe.createFetchHttpClient(async (url: URL | string) => {
  const { pathname, searchParams } = new URL(String(url));
  asked.push(pathname);
  const { status, body } = pathname === "/v1/subscriptions" ? list : subscription;
  const second = searchParams.has("starting_after") ? { data: [sub("active", "sub_2")], has_more: false } : {};
  return new Response(JSON.stringify({ ...body, ...second }), { status, headers: { "stripe-should-retry": "false" } });
}));
const sub = (status: string, id = "sub_1") => ({ id, object: "subscription", status });
const ok = (body: object): Reply => ({ status: 200, body });
const all = (...data: object[]) => ok({ object: "list", url: "/v1/subscriptions", has_more: false, data });
const missing = (what: string, hint = ""): Reply => ({ status: 404, body: { error: { type: "invalid_request_error", code: "resource_missing", message: `No such ${what}: 'x'${hint}` } } });
const fails: Reply = { status: 500, body: { error: { type: "api_error", message: "down" } } };
const TEST_OBJECT = "; a similar object exists in test mode, but a live mode key was used to make this request.";
const LIVE_OBJECT = "; a similar object exists in live mode, but a test mode key was used to make this request.";
const ask = (ids: { subscriptionId?: string | null; customerId?: string | null } = {}) =>
  askSubscription({ secretKey: randomUUID(), webhookSecret: "" }, { subscriptionId: "sub_1", customerId: "cus_1", ...ids });

beforeEach(() => { subscription = missing("subscription"); list = all(); asked.length = 0; });

it.each(["active", "trialing", "past_due", "incomplete", "unpaid", "paused"])("a subscription that is %s is found at once", async status => {
  subscription = ok(sub(status));
  expect(await ask()).toMatchObject({ state: "found", subscription: { status } });
  expect(asked).toEqual(["/v1/subscriptions/sub_1"]);
});

it("an id that is gone: there is none once the customer is known here and has nothing that runs", async () => {
  expect(await ask()).toEqual({ state: "none" });
  list = all(sub("incomplete_expired", "sub_9"));
  expect(await ask()).toEqual({ state: "none" });
});

it("another subscription of the customer that runs is found, also on a later page", async () => {
  list = all(sub("past_due", "sub_3"));
  expect(await ask()).toMatchObject({ state: "found", subscription: { id: "sub_3" } });
  list = ok({ object: "list", url: "/v1/subscriptions", has_more: true, data: [sub("incomplete_expired", "sub_9")] });
  expect(await ask()).toMatchObject({ state: "found", subscription: { id: "sub_2" } });
  // Beside an ended one too.
  subscription = ok(sub("canceled"));
  expect(await ask()).toMatchObject({ state: "found", subscription: { id: "sub_2" } });
  expect(await ask({ subscriptionId: null })).toMatchObject({ state: "found", subscription: { id: "sub_2" } });
});

it("an ended one stays found when nothing else runs", async () => {
  subscription = ok(sub("canceled"));
  expect(await ask()).toMatchObject({ state: "found", subscription: { status: "canceled" } });
  expect(await ask({ customerId: null })).toMatchObject({ state: "found", subscription: { status: "canceled" } });
});

it("a key that knows neither the subscription nor the customer proves nothing", async () => {
  list = missing("customer");
  expect(await ask()).toEqual({ state: "unknown" });
  expect(await ask({ customerId: null })).toEqual({ state: "unknown" });
  subscription = missing("subscription", LIVE_OBJECT);
  list = missing("customer", LIVE_OBJECT);
  expect(await ask()).toEqual({ state: "unknown" });
  expect(await ask({ subscriptionId: null })).toEqual({ state: "unknown" });
});

it("ids of Stripe's test mode never took real money", async () => {
  subscription = missing("subscription", TEST_OBJECT);
  list = missing("customer", TEST_OBJECT);
  expect(await ask()).toEqual({ state: "none", customerGone: true });
  expect(await ask({ subscriptionId: null })).toEqual({ state: "none", customerGone: true });
  expect(await ask({ customerId: null })).toEqual({ state: "none" });
  // Only one of the two is of the test mode: not proven.
  subscription = missing("subscription");
  expect(await ask()).toEqual({ state: "unknown" });
});

it("no answer is no answer, for the subscription and for the customer", async () => {
  subscription = fails;
  expect(await ask()).toEqual({ state: "unread" });
  for (const reply of [missing("subscription"), ok(sub("canceled"))]) {
    subscription = reply; list = fails;
    expect(await ask()).toEqual({ state: "unread" });
  }
}, 30_000);

it("without any id there is nothing to ask", async () => {
  expect(await ask({ subscriptionId: null, customerId: null })).toEqual({ state: "none" });
  expect(asked).toEqual([]);
});
