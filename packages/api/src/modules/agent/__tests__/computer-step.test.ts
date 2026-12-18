import { describe, expect, it, vi } from "vitest";
import { computeActionHash } from "../../approval/exact-action";
import { computerAction, superviseComputerStep } from "../computer-step";
import type { AuthorityTransaction } from "../../../lib/device-credential-store";

vi.mock("../../../lib/paired-outbox", () => ({
  issuePairedGrant: (transaction: AuthorityTransaction, attest: import("../../../lib/paired-outbox").TaskAttestation) =>
    transaction(async (tx) => ((await attest(tx)) ? "p16_test" : null)),
}));
vi.mock("../../approval/grant-clock", () => ({ grantClockIn: async () => new Date() }));

function fixture() {
  const now = Date.now();
  const preview = {
    op: "click",
    relaySessionId: "relay",
    localTaskId: "task",
    localActionId: "action",
    computerSessionId: "session",
    bundleId: "org.example",
    windowId: 123,
    revision: 3,
    pngSha256: "a".repeat(64),
    pointsWidth: 200,
    pointsHeight: 100,
    x: 8,
    y: 1,
    capturedAtMs: now - 100,
    expiresAtMs: now + 59000,
  };
  const actionHash = computeActionHash(computerAction("tenant", "run", preview));
  const original = {
    tenantId: "tenant",
    runId: "run",
    relaySessionId: "relay",
    localTaskId: "task",
    localActionId: "action",
    companyId: "co",
    pipelineId: "pipe",
    recipientUserId: "user",
    phoneSessionId: "phone",
    ownerSessionId: "owner",
    publicKey: "key",
    surface: "desktop" as const,
    actionHash,
  };
  const controller = new AbortController();
  const row = { expiresAt: new Date(now + 30000) };
  const updateMany = vi.fn();
  const transaction: AuthorityTransaction = (callback) =>
    callback({
      pairedApproval: { findFirstOrThrow: async () => row, updateMany },
    } as never);
  const host = {
    signal: controller.signal,
    attest: async () => ({ original, preview }),
    spend: vi.fn(async () => true),
    dispatch: vi.fn(async () => ({ approvalId: "p16_test", actionHash, applied: true })),
  };
  return { preview, original, row, controller, host, updateMany, run: () => superviseComputerStep(transaction, host) };
}

describe("supervised paired computer step", () => {
  it.each([{ x: 200 }, { y: -1 }, { op: "type" }, { localActionId: "a.b" }, { png: "raw" }, { expiresAtMs: Date.now() + 900000 }])(
    "rejects invalid or unreviewable inputs %o",
    (change) => {
      expect(() => computerAction("tenant", "run", { ...fixture().preview, ...change })).toThrow();
    },
  );
  it.each([
    { x: 9 },
    { windowId: 124 },
    { revision: 4 },
    { pngSha256: "b".repeat(64) },
    { computerSessionId: "other" },
    { relaySessionId: "other" },
  ])("binds %o", async (change) => {
    const f = fixture();
    Object.assign(f.preview, change);
    expect(await f.run()).toBe("denied");
    expect(f.host.spend).not.toHaveBeenCalled();
  });
  it("rolls back an overlong approval", async () => {
    const f = fixture();
    f.row.expiresAt = new Date(f.preview.expiresAtMs + 1);
    await expect(f.run()).rejects.toThrow("lifetime");
    expect(f.host.spend).not.toHaveBeenCalled();
  });
  it("revokes on Stop even before a late spend resolves", async () => {
    const f = fixture();
    f.host.spend.mockImplementation(async () => {
      f.controller.abort();
      expect(f.updateMany).toHaveBeenCalledOnce();
      return true;
    });
    expect(await f.run()).toBe("denied");
    expect(f.host.dispatch).not.toHaveBeenCalled();
    expect(f.updateMany).toHaveBeenCalledOnce();
  });
  it("requires a successful spend on every invocation", async () => {
    const f = fixture();
    f.host.spend.mockResolvedValueOnce(true).mockResolvedValue(false);
    expect(await f.run()).toBe("applied");
    expect(await f.run()).toBe("denied");
    expect(f.host.dispatch).toHaveBeenCalledOnce();
  });
  it("never retries lost or mismatched receipts", async () => {
    const f = fixture();
    f.host.dispatch.mockRejectedValueOnce(new Error("lost")).mockResolvedValueOnce({
      approvalId: "p16_other",
      actionHash: f.original.actionHash,
      applied: true,
    });
    expect(await f.run()).toBe("unconfirmed");
    expect(await f.run()).toBe("unconfirmed");
    expect(f.host.dispatch).toHaveBeenCalledTimes(2);
  });
});
