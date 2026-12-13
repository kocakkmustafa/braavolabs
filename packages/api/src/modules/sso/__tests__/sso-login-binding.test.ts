import { beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ tenant: vi.fn(), tenantOrThrow: vi.fn(), events: vi.fn(), findUser: vi.fn(), createUser: vi.fn(), updateMany: vi.fn(), activity: vi.fn() }));
const sso = vi.hoisted(() => ({ build: vi.fn(), consume: vi.fn(), tokens: vi.fn(), exchange: vi.fn(), refuseLink: vi.fn() }));
vi.mock("../../../lib/db", () => ({ prisma: {
  tenant: { findUnique: db.tenant, findUniqueOrThrow: db.tenantOrThrow }, entitlementEvent: { findMany: db.events },
  user: { findFirst: db.findUser, create: db.createUser, updateMany: db.updateMany }, activityLog: { create: db.activity },
}, tenantTx: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));
vi.mock("../../../lib/redis", () => ({ redis: {} }));
vi.mock("../../../lib/encryption", () => ({ encrypt: vi.fn(), decrypt: vi.fn() }));
vi.mock("../../../config/env", () => ({ env: { APP_URL: "https://app.braavolabs.com", NODE_ENV: "production" } }));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../../middleware/system-scope", () => ({ systemScope: () => (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../auth/auth.service", () => ({ issueSessionOrChallenge: sso.tokens, stashOAuthExchange: sso.exchange, refuseNewProviderLinkWhenMfaEnabled: sso.refuseLink }));
vi.mock("../sso.service", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sso.service")>(), buildAuthUrl: sso.build, consumeCallback: sso.consume,
}));
vi.mock("../../billing/entitlement-ledger.service", () => ({ getEffectivePlan: async () => "BUSINESS" }));
import { ssoAuthRouter } from "../sso.router";

function handler(path: string) {
  return (ssoAuthRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods.get).route.stack.at(-1).handle;
}
async function call(path: string, cookie: string | undefined, state = "state-A") {
  const res = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json: vi.fn(), redirect: vi.fn(), cookie: vi.fn(), clearCookie: vi.fn() };
  let error: any;
  await handler(path)({ headers: cookie === undefined ? {} : { cookie }, params: { tenantSlug: "acme" }, query: { code: "c", state } }, res, (e: unknown) => { error = e; });
  return { res, error };
}
const bound = { id: "u1", tenantId: "t1", email: "victim@example.invalid", name: "V", role: "MEMBER", oidcSubject: "sub-victim", avatarUrl: null };
beforeEach(() => {
  vi.clearAllMocks();
  const tenant = { id: "t1", plan: "BUSINESS", name: "Acme", slug: "acme" };
  db.tenant.mockResolvedValue(tenant); db.tenantOrThrow.mockResolvedValue(tenant); db.events.mockResolvedValue([]);
  db.activity.mockResolvedValue({}); db.updateMany.mockResolvedValue({ count: 1 });
  sso.consume.mockResolvedValue({ tenantId: "t1", sub: "sub-victim", email: "victim@example.invalid" });
  sso.tokens.mockResolvedValue({ token: "a", refreshToken: "r" }); sso.refuseLink.mockResolvedValue(undefined); sso.exchange.mockResolvedValue("xcode");
  sso.build.mockResolvedValue({ url: "https://idp.example.invalid/authorize", state: "state-A" });
});

describe("SSO state is bound to the initiating browser", () => {
  it("init sets an httpOnly, Secure, Lax, path-scoped, short-lived state cookie", async () => {
    const { res } = await call("/:tenantSlug", undefined);
    expect(res.cookie).toHaveBeenCalledWith("bv_sso_state", "state-A", expect.objectContaining({
      httpOnly: true, secure: true, sameSite: "lax", path: "/api/v1/auth/sso", maxAge: 600_000,
    }));
    expect(res.redirect).toHaveBeenCalledWith("https://idp.example.invalid/authorize");
  });
  it("rejects a callback with no cookie, before redeeming the server state", async () => {
    const { res, error } = await call("/:tenantSlug/callback", undefined);
    expect(error).toMatchObject({ statusCode: 400 });
    expect(sso.consume).not.toHaveBeenCalled(); expect(db.createUser).not.toHaveBeenCalled(); expect(sso.tokens).not.toHaveBeenCalled();
    expect(res.clearCookie).toHaveBeenCalled();
  });
  it.each([["a different value", "bv_sso_state=state-B"], ["a different length", "bv_sso_state=x"], ["an unrelated cookie", "other=state-A"]])(
    "rejects a callback carrying %s", async (_n, cookie) => {
      const { error } = await call("/:tenantSlug/callback", cookie);
      expect(error).toMatchObject({ statusCode: 400 }); expect(sso.consume).not.toHaveBeenCalled(); expect(sso.tokens).not.toHaveBeenCalled();
    });
  it("rejects a callback when the state cookie appears twice (planted duplicate)", async () => {
    const { error } = await call("/:tenantSlug/callback", "bv_sso_state=evil; bv_sso_state=state-A");
    expect(error).toMatchObject({ statusCode: 400 }); expect(sso.consume).not.toHaveBeenCalled();
  });
  it("redirects an IdP error to the login page without touching state, users or tokens", async () => {
    const res = { statusCode: 200, redirect: vi.fn(), cookie: vi.fn(), clearCookie: vi.fn() };
    let error: unknown;
    await handler("/:tenantSlug/callback")({ headers: {}, params: { tenantSlug: "acme" }, query: { error: "access_denied" } }, res, (e: unknown) => { error = e; });
    expect(error).toBeUndefined();
    expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining("sso_error=access_denied"));
    expect(sso.consume).not.toHaveBeenCalled(); expect(db.findUser).not.toHaveBeenCalled(); expect(sso.tokens).not.toHaveBeenCalled();
  });
  it("accepts the matching cookie and clears it (single use)", async () => {
    db.findUser.mockResolvedValueOnce(bound);
    const { res, error } = await call("/:tenantSlug/callback", "a=b; bv_sso_state=state-A");
    expect(error).toBeUndefined();
    expect(sso.consume).toHaveBeenCalledWith({ code: "c", state: "state-A" });
    expect(res.clearCookie).toHaveBeenCalledWith("bv_sso_state", expect.objectContaining({ path: "/api/v1/auth/sso" }));
    expect(res.redirect).toHaveBeenCalled();
  });
});

describe("SSO account mapping is by IdP subject", () => {
  const ok = "bv_sso_state=state-A";
  it("scopes both lookups and the first-binding write to the connection's tenant", async () => {
    sso.consume.mockResolvedValue({ tenantId: "t1", sub: "sub-new", email: "victim@example.invalid" });
    db.findUser.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...bound, oidcSubject: null });
    await call("/:tenantSlug/callback", ok);
    expect(db.findUser).toHaveBeenNthCalledWith(1, { where: { tenantId: "t1", oidcSubject: "sub-new" } });
    expect(db.findUser).toHaveBeenNthCalledWith(2, { where: { tenantId: "t1", email: "victim@example.invalid" } });
    expect(db.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "u1", tenantId: "t1", oidcSubject: null } }));
  });
  it("rejects an empty sub with 401 and performs no lookup or binding", async () => {
    sso.consume.mockResolvedValue({ tenantId: "t1", sub: "", email: "victim@example.invalid" });
    const { error } = await call("/:tenantSlug/callback", ok);
    expect(error).toMatchObject({ statusCode: 401 });
    expect(db.findUser).not.toHaveBeenCalled(); expect(db.updateMany).not.toHaveBeenCalled(); expect(db.createUser).not.toHaveBeenCalled(); expect(sso.tokens).not.toHaveBeenCalled();
  });
  it("rejects a different sub whose email matches an already-bound account", async () => {
    sso.consume.mockResolvedValue({ tenantId: "t1", sub: "sub-attacker", email: "victim@example.invalid" });
    db.findUser.mockResolvedValueOnce(null).mockResolvedValueOnce(bound);
    const { error, res } = await call("/:tenantSlug/callback", ok);
    expect(error).toMatchObject({ statusCode: 403 });
    expect(db.updateMany).not.toHaveBeenCalled(); expect(db.createUser).not.toHaveBeenCalled();
    expect(sso.tokens).not.toHaveBeenCalled(); expect(res.redirect).not.toHaveBeenCalled();
  });
  it("records the sub on first binding of an unlinked existing account", async () => {
    sso.consume.mockResolvedValue({ tenantId: "t1", sub: "sub-new", email: "victim@example.invalid" });
    db.findUser.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...bound, oidcSubject: null });
    const { error } = await call("/:tenantSlug/callback", ok);
    expect(error).toBeUndefined();
    expect(db.updateMany).toHaveBeenCalledWith({ where: { id: "u1", tenantId: "t1", oidcSubject: null }, data: expect.objectContaining({ oidcSubject: "sub-new" }) });
    expect(sso.tokens).toHaveBeenCalledWith(expect.objectContaining({ id: "u1" }));
  });
  it("refuses first binding of an unlinked account that has TOTP enabled (BRA-181): no write, no session", async () => {
    sso.consume.mockResolvedValue({ tenantId: "t1", sub: "sub-new", email: "victim@example.invalid" });
    db.findUser.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...bound, oidcSubject: null });
    sso.refuseLink.mockRejectedValue({ statusCode: 403 });
    const { error } = await call("/:tenantSlug/callback", ok);
    expect(error).toMatchObject({ statusCode: 403 });
    expect(sso.refuseLink).toHaveBeenCalledWith("u1");
    expect(db.updateMany).not.toHaveBeenCalled(); expect(sso.tokens).not.toHaveBeenCalled();
  });
  it("rejects when the first-binding write loses a race", async () => {
    db.findUser.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...bound, oidcSubject: null });
    db.updateMany.mockResolvedValue({ count: 0 });
    const { error } = await call("/:tenantSlug/callback", ok);
    expect(error).toMatchObject({ statusCode: 403 }); expect(sso.tokens).not.toHaveBeenCalled();
  });
  it("matches a later login by sub alone, without an email lookup or rewrite", async () => {
    db.findUser.mockResolvedValueOnce(bound);
    sso.consume.mockResolvedValue({ tenantId: "t1", sub: "sub-victim", email: "changed@example.invalid" });
    const { error } = await call("/:tenantSlug/callback", ok);
    expect(error).toBeUndefined();
    expect(db.findUser).toHaveBeenCalledTimes(1);
    expect(db.findUser).toHaveBeenCalledWith({ where: { tenantId: "t1", oidcSubject: "sub-victim" } });
    expect(db.updateMany).not.toHaveBeenCalled();
  });
  it("provisions a new member with the sub when nothing matches", async () => {
    db.findUser.mockResolvedValue(null); db.createUser.mockResolvedValue({ ...bound, id: "u2" });
    await call("/:tenantSlug/callback", ok);
    expect(db.createUser).toHaveBeenCalledWith({ data: expect.objectContaining({ oidcSubject: "sub-victim", role: "MEMBER" }) });
  });
});
