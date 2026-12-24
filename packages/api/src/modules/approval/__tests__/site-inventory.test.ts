import { describe, expect, it } from "vitest";
import { computeActionHash } from "../exact-action";
import { PERMISSION_RECORD, permissionAction, permissionScopeHash } from "../scoped-policy";
import { runDetailApproval } from "../list-select";
import { type StoredDecision, type StoredPermission, verifySiteEntry } from "../site-inventory";

const authority = {
  tenantId: "t1", userId: "u1", companyId: "c1", agentId: "a1", runId: "r1", planVersion: 1,
  role: "MEMBER" as const, authorizationRevision: "rev", policyRevision: "p1", toolName: "browser.read" as const,
  origin: "https://example.org", baseline: "inherit" as const, restriction: "inherit" as const,
  mode: "auto" as const, costMicros: 0, thresholdMicros: 1,
};
const expiresAt = 4_000_000_000_000;

function fixture(duration: "task" | "always", surface: "desktop" | "cli" | "phone" = "desktop") {
  const choice = { duration, surface, actionHash: `v1:${"1".repeat(64)}`, expiresAt };
  const row: StoredPermission = {
    decisionId: "d1", tenantId: "t1", userId: "u1", duration, surface, expiresAt: new Date(expiresAt),
    scopeHash: permissionScopeHash(authority, duration),
  };
  const decision: StoredDecision = {
    id: "d1", tenantId: "t1", runId: "r1", consumedAt: new Date(1), decidedBy: "u1", status: "APPROVED",
    actionHash: computeActionHash(permissionAction(authority, choice)),
    metadata: { other: true, [PERMISSION_RECORD]: { authority, choice } },
  };
  return { row, decision, choice };
}

describe("site inventory", () => {
  it("restores origin, agent and scope from a matching decision", () => {
    const { row, decision } = fixture("task");
    expect(verifySiteEntry(row, decision)).toEqual({
      decisionId: "d1", duration: "task", surface: "desktop", expiresAt: new Date(expiresAt), verified: true,
      origin: "https://example.org", toolName: "browser.read", companyId: "c1", agentId: "a1", runId: "r1",
    });
    const always = fixture("always", "cli");
    expect(verifySiteEntry(always.row, always.decision)).toMatchObject({ verified: true, runId: null, surface: "cli" });
  });

  it("keeps orphaned, legacy or tampered rows revocable but unverified", () => {
    const { row, decision, choice } = fixture("task");
    const tampered = (meta: unknown) => verifySiteEntry(row, { ...decision, metadata: meta });
    expect(verifySiteEntry(row, undefined)).toMatchObject({ verified: false, decisionId: "d1" });
    expect(tampered({})).toMatchObject({ verified: false });
    expect(tampered([])).toMatchObject({ verified: false });
    expect(tampered({ [PERMISSION_RECORD]: { authority: { ...authority, origin: "https://evil.example" }, choice } }))
      .toMatchObject({ verified: false });
    expect(tampered({ [PERMISSION_RECORD]: { authority: { ...authority, userId: "u2" }, choice } }))
      .toMatchObject({ verified: false });
    expect(tampered({ [PERMISSION_RECORD]: { authority, choice: { ...choice, expiresAt: expiresAt + 1 } } }))
      .toMatchObject({ verified: false });
    for (const patch of [{ decidedBy: "u2" }, { tenantId: "t2" }, { status: "PENDING" }, { actionHash: null },
      { actionHash: `v1:${"2".repeat(64)}` }, { id: "d2" }, { runId: "r2" }, { consumedAt: null }]) {
      expect(verifySiteEntry(row, { ...decision, ...patch })).toMatchObject({ verified: false });
    }
    expect(verifySiteEntry({ ...row, scopeHash: "0".repeat(64) }, decision)).toMatchObject({ verified: false });
    expect(verifySiteEntry({ ...row, surface: "cli" }, decision)).toMatchObject({ verified: false });
  });

  it("restores an always row from durable columns once its decision is gone (ONY-06)", () => {
    const durable = { companyId: "c1", agentId: "a1", toolName: "browser.read", origin: "https://example.org",
      policyEpoch: 7n, decidedChannel: "desktop", clientId: "computer-1" };
    const always = fixture("always");
    const row = { ...always.row, ...durable };
    expect(verifySiteEntry(row, undefined)).toEqual({
      decisionId: "d1", duration: "always", surface: "desktop", expiresAt: new Date(expiresAt), verified: true,
      origin: "https://example.org", toolName: "browser.read", companyId: "c1", agentId: "a1", runId: null,
    });
    // While the decision exists, both records must agree (channel and client too).
    const stamped = { ...always.decision, decidedChannel: "desktop", decidedClientId: "computer-1" };
    expect(verifySiteEntry(row, stamped)).toMatchObject({ verified: true, runId: null });
    expect(verifySiteEntry(row, always.decision)).toMatchObject({ verified: false });
    expect(verifySiteEntry(row, { ...stamped, decidedClientId: "computer-2" })).toMatchObject({ verified: false });
    expect(verifySiteEntry({ ...row, origin: "https://other.example" }, stamped)).toMatchObject({ verified: false });
    expect(verifySiteEntry({ ...row, agentId: "a2" }, stamped)).toMatchObject({ verified: false });
    // Partial durable columns never fall back to "verified" through the decision.
    expect(verifySiteEntry({ ...row, policyEpoch: null }, stamped)).toMatchObject({ verified: false });
    // Incomplete or inconsistent durable columns behave as legacy rows.
    for (const patch of [{ policyEpoch: null }, { decidedChannel: "cli" }, { clientId: null }, { origin: "http://example.org" },
      { origin: "https://*.example.org" }, { toolName: "browser.write" }]) {
      expect(verifySiteEntry({ ...row, ...patch }, undefined)).toMatchObject({ verified: false });
    }
    // A task row is not restored without its run.
    const task = fixture("task");
    expect(verifySiteEntry({ ...task.row, ...durable }, undefined)).toMatchObject({ verified: false });
  });

  it("never lists malformed or phone standing rows", () => {
    const { row, decision } = fixture("task");
    expect(verifySiteEntry({ ...row, duration: "once" }, decision)).toBeNull();
    expect(verifySiteEntry({ ...row, surface: "web" }, decision)).toBeNull();
    const always = fixture("always");
    expect(verifySiteEntry({ ...always.row, surface: "phone" }, always.decision)).toBeNull();
  });

  it("strips the record from generic approval payloads", () => {
    const { decision } = fixture("task");
    expect(decision.metadata).toHaveProperty(PERMISSION_RECORD);
    expect(runDetailApproval(decision).metadata).toEqual({});
    expect(runDetailApproval({ id: "x", metadata: { toolName: "browser.read" } })).toMatchObject({ id: "x", metadata: { toolName: "browser.read" } });
    for (const metadata of [null, [], "x"]) expect(runDetailApproval({ metadata }).metadata).toEqual({});
  });
});
