import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ tenant: vi.fn(), tenantOrThrow: vi.fn(), events: vi.fn(), user: vi.fn(), createUser: vi.fn(), updateUser: vi.fn(), activity: vi.fn() }));
const sso = vi.hoisted(() => ({ upsert: vi.fn(), build: vi.fn(), consume: vi.fn(), tokens: vi.fn(), exchange: vi.fn(), gate: vi.fn(), refuseLink: vi.fn() }));
vi.mock("../../../lib/db", () => ({ prisma: {
  tenant: { findUnique: db.tenant, findUniqueOrThrow: db.tenantOrThrow }, entitlementEvent: { findMany: db.events },
  user: { findFirst: db.user, create: db.createUser, update: db.updateUser, updateMany: db.updateUser }, activityLog: { create: db.activity },
}, tenantTx: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));
vi.mock("../../../lib/redis", () => ({ redis: {} }));
vi.mock("../../../lib/encryption", () => ({ encrypt: vi.fn(), decrypt: vi.fn() }));
vi.mock("../../../config/env", () => ({ env: { APP_URL: "https://app.braavolabs.com" } }));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../../middleware/system-scope", () => ({ systemScope: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../auth/auth.service", () => ({ issueTokenPair: sso.tokens, stashOAuthExchange: sso.exchange, issueSessionOrChallenge: sso.gate, refuseNewProviderLinkWhenMfaEnabled: sso.refuseLink }));
const planOverride = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("../../billing/entitlement-ledger.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../billing/entitlement-ledger.service")>();
  // BRA-181 tests need a paid tenant; every other test keeps the real ledger logic.
  return { ...real, getEffectivePlan: (...args: Parameters<typeof real.getEffectivePlan>) => planOverride.value ? Promise.resolve(planOverride.value) : real.getEffectivePlan(...args) };
});
vi.mock("../sso.service", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sso.service")>(),
  upsertOidcConnection: sso.upsert, buildAuthUrl: sso.build, consumeCallback: sso.consume,
}));
import { ssoAuthRouter, ssoConfigRouter } from "../sso.router";

function handler(router: any, method: string, path: string) {
  return router.stack.find((layer: any) => layer.route?.path === path && layer.route.methods[method]).route.stack.at(-1).handle;
}
async function invoke(router: any, method: string, path: string) {
  const res = { statusCode: 200, body: undefined as unknown, status(code: number) { this.statusCode = code; return this; }, json(value: unknown) { this.body = value; return this; }, redirect: vi.fn(), cookie: vi.fn(), clearCookie: vi.fn() };
  let error: unknown;
  await handler(router, method, path)({ headers: { cookie: "bv_sso_state=local-state" }, auth: { tenantId: "tenant-A", userId: "user-A", role: "OWNER" }, params: { tenantSlug: "local-workspace" }, query: { code: "local-idp-code", state: "local-state" }, body: { issuer: "https://idp.example.invalid", clientId: "local-client", clientSecret: "local-test-secret", redirectUri: "https://api.braavolabs.com/api/v1/auth/sso/local-workspace/callback" } }, res, (err: unknown) => { error = err; });
  return { res, error };
}
beforeEach(() => {
  vi.clearAllMocks();
  const tenant = { id: "tenant-A", plan: "BUSINESS", name: "Local workspace", slug: "local-workspace" };
  db.tenant.mockResolvedValue(tenant); db.tenantOrThrow.mockResolvedValue(tenant); db.events.mockResolvedValue([]);
  db.user.mockResolvedValue({ id: "user-A", tenantId: "tenant-A", oidcSubject: "local-subject", email: "user@example.invalid", name: "Local user", role: "MEMBER" });
  db.activity.mockResolvedValue({}); sso.upsert.mockResolvedValue({ id: "local-oidc" }); sso.build.mockResolvedValue({ url: "https://idp.example.invalid/authorize" });
  sso.consume.mockResolvedValue({ tenantId: "tenant-A", sub: "local-subject", email: "user@example.invalid", name: "Local user" }); sso.tokens.mockResolvedValue({ token: "local-access", refreshToken: "local-refresh" }); sso.exchange.mockResolvedValue("local-exchange-code");
});
const expired = { id: "expired", source: "google", streamId: "mobile", sourceTimestamp: new Date("2026-08-01T00:00:00Z"), type: "purchase", planTier: "BUSINESS", expiresAt: new Date("2020-01-01T00:00:00Z"), autoRenew: true };
describe("SSO consults current paid authority before effects", () => {
  it("denies config upsert after ledger expiry despite a stale legacy Business plan", async () => {
    db.events.mockResolvedValue([expired]); const { error } = await invoke(ssoConfigRouter, "put", "/oidc");
    expect(error).toMatchObject({ statusCode: 402 }); expect(sso.upsert).not.toHaveBeenCalled(); expect(db.activity).not.toHaveBeenCalled();
    // BRA-255: no web pricing page (web does not sell); status code unchanged
    expect((error as Error).message).toBe("Enterprise SSO is not available on current plans.");
    expect((error as Error).message).not.toMatch(/pricing/i);
    expect(db.events).toHaveBeenCalledWith({ where: { tenantId: "tenant-A" } });
  });
  it("denies public init after expiry before an IdP redirect", async () => {
    db.events.mockResolvedValue([expired]); const { res, error } = await invoke(ssoAuthRouter, "get", "/:tenantSlug");
    expect(error).toBeUndefined(); expect(res.statusCode).toBe(402); expect(sso.build).not.toHaveBeenCalled(); expect(res.redirect).not.toHaveBeenCalled();
  });
  it("rechecks a completed IdP callback before user mutation or token issuance", async () => {
    db.events.mockResolvedValue([expired]); const { error, res } = await invoke(ssoAuthRouter, "get", "/:tenantSlug/callback");
    expect(error).toMatchObject({ statusCode: 402 }); expect(db.user).not.toHaveBeenCalled(); expect(db.createUser).not.toHaveBeenCalled(); expect(db.updateUser).not.toHaveBeenCalled();
    expect(sso.tokens).not.toHaveBeenCalled(); expect(sso.exchange).not.toHaveBeenCalled(); expect(res.redirect).not.toHaveBeenCalled();
  });
  it.each(["INDIVIDUAL", "TEAM", "CREATOR", "PRO", "MANUAL_REVIEW", "BUSINESS"])("does not invent SSO for the normalized empty-ledger %s tier", async (plan) => {
    db.tenant.mockResolvedValue({ id: "tenant-A", plan }); const { error } = await invoke(ssoConfigRouter, "put", "/oidc");
    expect(error).toMatchObject({ statusCode: 402 }); expect(sso.upsert).not.toHaveBeenCalled();
  });
});

// BRA-181: the SSO callback goes through the shared second-factor gate.
describe("SSO callback and the TOTP second factor (BRA-181)", () => {
  afterEach(() => { planOverride.value = null; });
  const linkedUser = { id: "user-A", tenantId: "tenant-A", oidcSubject: "local-subject", email: "user@example.invalid", name: "Local user", role: "MEMBER" };
  beforeEach(() => {
    planOverride.value = "BUSINESS";
    sso.refuseLink.mockResolvedValue(undefined);
    sso.gate.mockResolvedValue({ mfaRequired: true, mfaToken: "opaque-challenge-value-123", methods: ["totp", "recovery_code"] });
  });

  it("a linked user is passed to the gate; its outcome (challenge) is what gets stashed; the redirect carries only the exchange code", async () => {
    const { res, error } = await invoke(ssoAuthRouter, "get", "/:tenantSlug/callback");
    expect(error).toBeUndefined();
    expect(sso.gate).toHaveBeenCalledTimes(1);
    expect(sso.gate.mock.calls[0]![0]).toMatchObject({ id: "user-A", tenantId: "tenant-A", role: "MEMBER", tenant: { slug: "local-workspace" } });
    expect(sso.exchange).toHaveBeenCalledWith({ mfaRequired: true, mfaToken: "opaque-challenge-value-123", methods: ["totp", "recovery_code"] });
    const url = (res.redirect as any).mock.calls[0][0] as string;
    expect(url).toContain("code=local-exchange-code");
    expect(url).not.toContain("opaque-challenge-value-123");
    expect(sso.tokens).not.toHaveBeenCalled(); // tokens are never minted here directly any more
    expect(sso.refuseLink).not.toHaveBeenCalled(); // already linked: nothing new is linked
  });

  it("an email-only match (first-time IdP link) asks the link ban BEFORE writing; a refusal stops everything", async () => {
    db.user.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...linkedUser, oidcSubject: null });
    const refusal = Object.assign(new Error("MFA required to link"), { statusCode: 403, code: "MFA_REQUIRED_TO_LINK" });
    sso.refuseLink.mockRejectedValue(refusal);
    const { error, res } = await invoke(ssoAuthRouter, "get", "/:tenantSlug/callback");
    expect(error).toBe(refusal);
    expect(sso.refuseLink).toHaveBeenCalledWith("user-A");
    expect(db.updateUser).not.toHaveBeenCalled();
    expect(sso.gate).not.toHaveBeenCalled();
    expect(sso.exchange).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it("without MFA the email-only link proceeds exactly as before and the gate issues the session", async () => {
    db.user.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...linkedUser, oidcSubject: null });
    db.updateUser.mockResolvedValue({ count: 1 });
    sso.gate.mockResolvedValue({ token: "t", refreshToken: "r", user: {}, tenant: {} });
    const { error } = await invoke(ssoAuthRouter, "get", "/:tenantSlug/callback");
    expect(error).toBeUndefined();
    expect(sso.refuseLink).toHaveBeenCalledWith("user-A");
    expect(db.updateUser).toHaveBeenCalledTimes(1);
    expect(db.updateUser).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ oidcSubject: null }) }));
    expect(sso.exchange).toHaveBeenCalledWith({ token: "t", refreshToken: "r", user: {}, tenant: {} });
  });
});
