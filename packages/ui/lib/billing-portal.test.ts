/** BRA-326: the "Manage Billing" navigation rule. Navigate only to an absolute https: address; otherwise stay and show an error. */
import { describe, expect, it, vi } from "vitest";
import { billingPortalTarget, openBillingPortal } from "./billing-portal";

const GO = "https://billing.stripe.com/p/session/test_abc123";

describe("billingPortalTarget (BRA-326)", () => {
  it.each<[string, unknown]>([
    ["no response (undefined)", undefined],
    ["null response", null],
    ["empty object (no url field)", {}],
    ["url: undefined", { url: undefined }],
    ["url: null", { url: null }],
    ["url: empty string", { url: "" }],
    ["url: spaces only", { url: "   " }],
    ["url: tab/newline only", { url: "\t\n" }],
    ["url: number", { url: 42 }],
    ["url: object", { url: { href: GO } }],
    ["url: array", { url: [GO] }],
    ["url: boolean", { url: true }],
    ["url: the string 'undefined'", { url: "undefined" }],
    ["url: the string 'null'", { url: "null" }],
    ["relative path /settings/x", { url: "/settings/x" }],
    ["relative path settings/x", { url: "settings/x" }],
    ["protocol-relative //host/x", { url: "//billing.stripe.com/x" }],
    ["http: (not https)", { url: "http://billing.stripe.com/x" }],
    ["javascript:", { url: "javascript:alert(1)" }],
    ["data:", { url: "data:text/html,<b>x</b>" }],
    ["unparseable string", { url: "https://" }],
    ["unparseable garbage", { url: "not a url at all" }],
    ["ftp:", { url: "ftp://example.com/x" }],
    ["string response, not an object", GO],
    ["array response", [GO]],
    ["number response", 7],
  ])("no navigation: %s", (_name, input) => {
    expect(billingPortalTarget(input)).toBeNull();
  });

  it.each<[string, unknown, string]>([
    ["valid https address", { url: GO }, GO],
    ["https with query", { url: "https://billing.stripe.com/p/s?x=1&y=2" }, "https://billing.stripe.com/p/s?x=1&y=2"],
    ["upper-case scheme still https", { url: "HTTPS://billing.stripe.com/x" }, "https://billing.stripe.com/x"],
  ])("navigate: %s", (_name, input, expected) => {
    expect(billingPortalTarget(input)).toBe(expected);
  });
});

describe("openBillingPortal (BRA-326)", () => {
  it("navigates exactly once on a valid address and reports nothing", async () => {
    const navigate = vi.fn(), fail = vi.fn();
    await openBillingPortal({ request: async () => ({ url: GO }), navigate, fail });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith(GO);
    expect(fail).not.toHaveBeenCalled();
  });
  it("resolves true only when it navigated", async () => {
    expect(await openBillingPortal({ request: async () => ({ url: GO }), navigate: () => {}, fail: () => {} })).toBe(true);
    expect(await openBillingPortal({ request: async () => ({}), navigate: () => {}, fail: () => {} })).toBe(false);
    expect(await openBillingPortal({ request: async () => { throw new Error("x"); }, navigate: () => {}, fail: () => {} })).toBe(false);
  });
  it.each([[{}], [{ url: "" }], [undefined], [{ url: "/settings/undefined" }]])("a bad response %j does not navigate and reports once", async (response) => {
    const navigate = vi.fn(), fail = vi.fn();
    await openBillingPortal({ request: async () => response, navigate, fail });
    expect(navigate).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
  });
  it("a thrown request does not navigate and reports the error", async () => {
    const navigate = vi.fn(), fail = vi.fn(), boom = new Error("boom");
    await openBillingPortal({ request: async () => { throw boom; }, navigate, fail });
    expect(navigate).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith(boom);
  });
  it("a request that times out does not navigate", async () => {
    const navigate = vi.fn(), fail = vi.fn();
    await openBillingPortal({ request: () => Promise.reject(Object.assign(new Error("t"), { name: "TimeoutError" })), navigate, fail });
    expect(navigate).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
  });
  it("a request that throws synchronously does not navigate", async () => {
    const navigate = vi.fn(), fail = vi.fn();
    await openBillingPortal({ request: () => { throw new Error("sync"); }, navigate, fail });
    expect(navigate).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
  });
  it("when the owner is gone (active() false) it neither navigates nor reports", async () => {
    const navigate = vi.fn(), fail = vi.fn();
    await openBillingPortal({ request: async () => ({ url: GO }), navigate, fail, active: () => false });
    await openBillingPortal({ request: async () => ({}), navigate, fail, active: () => false });
    expect(navigate).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
  });
  it("never logs the address or the response body", async () => {
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    await openBillingPortal({ request: async () => ({ url: "http://secret.example/x", body: "SECRET-BODY" }), navigate: () => {}, fail: () => {} });
    await openBillingPortal({ request: async () => { throw new Error("SECRET-ERR"); }, navigate: () => {}, fail: () => {} });
    for (const s of spies) { expect(s).not.toHaveBeenCalled(); s.mockRestore(); }
  });
});
