import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../grant-clock", () => ({ grantClockIn: async () => new Date() }));
vi.mock("../../agent/registry", () => ({
  getTool: () => undefined,
  isMoneyTouching: (m: { moneyTouching?: boolean; requiresApproval: boolean } | undefined) =>
    !!m && (m.moneyTouching ?? m.requiresApproval),
}));

import {
  GuestApprovalUnavailable, guestEligible, guestScopeHash, guestSigningFields, guestTokenHash,
  isGuestApprovalEnabled, issueGuestApproval, redeemGuestApproval,
} from "../guest-approval";

const low = { meta: { requiresApproval: false, riskLevel: "low" as const } };
const tools: Record<string, { meta?: Record<string, unknown>; unavailableReason?: string }> = {
  read_low: low,
  medium: { meta: { requiresApproval: false, riskLevel: "medium" } },
  high: { meta: { requiresApproval: true, riskLevel: "high" } },
  money: { meta: { requiresApproval: false, riskLevel: "low", moneyTouching: true } },
  paid: { meta: { requiresApproval: false, riskLevel: "low", paidExternalCall: true } },
  priced: { meta: { requiresApproval: false, riskLevel: "low", estimateCostUsd: () => 1 } },
  control: { meta: { requiresApproval: false, riskLevel: "low", externalControl: true } },
  always: { meta: { requiresApproval: false, riskLevel: "low", alwaysRequiresApproval: true } },
  ask: { meta: { requiresApproval: false, riskLevel: "low", interrupt: "INPUT" } },
  off: { ...low, unavailableReason: "disabled" },
  bare: {},
};
const lookup = (name: string) => tools[name] as never;
const card = (over: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) => ({
  id: "appr_1", runId: "run_1", type: "SPEND", description: "Read the report", amountUsd: null,
  metadata: { toolName: "read_low", input: { q: 1 }, riskLevel: "low", ...metadata }, paired: false, ...over,
});

afterEach(() => { vi.unstubAllEnvs(); });

describe("EKP-09 guest eligibility", () => {
  it("allows only a registry low-risk tool card", () => {
    expect(guestEligible(card(), lookup)).toBe(true);
    expect(guestEligible(card({ amountUsd: "0" }), lookup)).toBe(true);
  });

  it.each(["medium", "high", "money", "paid", "priced", "control", "always", "ask", "off", "bare", "unknown", "mcp_x"])(
    "refuses tool %s", name => {
      expect(guestEligible(card({}, { toolName: name }), lookup)).toBe(false);
    });

  it("refuses non-tool cards, amounts, paired deliveries and risky metadata", () => {
    for (const type of ["INPUT", "EXTERNAL_CONTROL", "HANDOFF", "SANDBOX_ESCAPE"]) {
      expect(guestEligible(card({ type }), lookup)).toBe(false);
    }
    expect(guestEligible(card({ amountUsd: "0.01" }), lookup)).toBe(false);
    expect(guestEligible(card({ paired: true }), lookup)).toBe(false);
    expect(guestEligible(card({ id: "p16_" + "a".repeat(36) }), lookup)).toBe(false);
    expect(guestEligible(card({ metadata: null }), lookup)).toBe(false);
    expect(guestEligible(card({ metadata: ["read_low"] }), lookup)).toBe(false);
    for (const extra of [{ moneyTouching: true }, { reversible: false }, { mcpAskScope: {} }, { runStepId: "s" },
      { guestApproval: { v: 2 } }]) {
      expect(guestEligible(card({}, extra), lookup)).toBe(false);
    }
  });

  it("requires the card's own low risk stamp and refuses deploy/merge names", () => {
    expect(guestEligible(card({}, { riskLevel: "high" }), lookup)).toBe(false);
    expect(guestEligible(card({}, { riskLevel: undefined }), lookup)).toBe(false);
    tools.deploy_release = low;
    expect(guestEligible(card({}, { toolName: "deploy_release" }), lookup)).toBe(false);
  });

  it("ignores a forged low riskLevel in card metadata", () => {
    expect(guestEligible(card({}, { toolName: "high", riskLevel: "low" }), lookup)).toBe(false);
  });
});

describe("EKP-09 guest binding", () => {
  it("domain-separates the token hash and binds the card content and token", () => {
    const h = guestTokenHash("a".repeat(43));
    expect(h).toMatch(/^[a-f0-9]{64}$/);
    expect(h).not.toBe(guestTokenHash("b".repeat(43)));
    const base = guestScopeHash(card(), h);
    expect(guestScopeHash(card(), h)).toBe(base);
    expect(guestScopeHash(card({ description: "Other" }), h)).not.toBe(base);
    expect(guestScopeHash(card({}, { input: { q: 2 } }), h)).not.toBe(base);
    expect(guestScopeHash(card(), guestTokenHash("b".repeat(43)))).not.toBe(base);
  });

  it("signs a guest-only approval id and action, never a paired or ordered one", () => {
    const tokenHash = guestTokenHash("a".repeat(43));
    const fields = guestSigningFields({ tenantId: "t", userId: "u", runId: "run_1", approvalId: "appr_1",
      scopeHash: "f".repeat(64), tokenHash, expiresAtMs: 1 }, { deviceId: "d", keyId: "k", sessionId: "s" });
    expect(fields.approvalId).toBe("guest-approval:appr_1");
    expect(fields.actionId).toBe("guest-issue");
    expect(fields.nonce).toBe(tokenHash.slice(0, 32));
    expect(fields.actionHash).toBe("v1:" + "f".repeat(64));
  });
});

describe("EKP-09 flag", () => {
  it("is off unless exactly true", () => {
    expect(isGuestApprovalEnabled({})).toBe(false);
    expect(isGuestApprovalEnabled({ GUEST_APPROVAL: "1" })).toBe(false);
    expect(isGuestApprovalEnabled({ GUEST_APPROVAL: "true" })).toBe(true);
  });

  it("refuses issue and redeem before touching the database while off", async () => {
    vi.stubEnv("GUEST_APPROVAL", "false");
    const tx = new Proxy({}, { get: () => { throw new Error("database touched"); } }) as never;
    await expect(issueGuestApproval(tx, { tenantId: "t", userId: "u" }, {})).rejects.toBeInstanceOf(GuestApprovalUnavailable);
    await expect(redeemGuestApproval(tx, "t", {})).rejects.toBeInstanceOf(GuestApprovalUnavailable);
  });

  it("refuses malformed input before touching the database while on", async () => {
    vi.stubEnv("GUEST_APPROVAL", "true");
    const tx = new Proxy({}, { get: () => { throw new Error("database touched"); } }) as never;
    await expect(issueGuestApproval(tx, { tenantId: "t", userId: "u" }, { approvalId: "a" }))
      .rejects.toBeInstanceOf(GuestApprovalUnavailable);
    await expect(redeemGuestApproval(tx, "t", { approvalId: "a", token: "short", decision: "APPROVED" }))
      .rejects.toBeInstanceOf(GuestApprovalUnavailable);
  });
});
