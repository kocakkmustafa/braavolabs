/**
 * BRA-227 PR-1b(b): the `otherGate` read of a denied sandbox-escape (escape-denied.ts) carries the run -> pipeline ->
 * company -> tenantId scope like every other query of the decide path (#375 closed the sibling in approval/router.ts).
 * Behaviour is unchanged for the same tenant: an open sibling gate still keeps the run waiting.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { resumeAfterEscapeDenied } from "../escape-denied";

describe("resumeAfterEscapeDenied — otherGate tenant scope", () => {
  it("reads the other pending gate under the caller's tenant; a sibling gate keeps the run waiting (no enqueue)", async () => {
    const findFirstApproval = vi.fn().mockResolvedValue({ id: "other" });
    const tx = {
      run: { findFirst: vi.fn().mockResolvedValue({ status: "WAITING_APPROVAL" }), updateMany: vi.fn() },
      steeringMessage: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({}) },
      approval: { findFirst: findFirstApproval },
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
    const out = await resumeAfterEscapeDenied(tx, "ap-1", "run-1", "tenant-1", "user-1", {});
    expect(out.enqueue).toBe(false);
    expect(findFirstApproval).toHaveBeenCalledTimes(1);
    expect(findFirstApproval.mock.calls[0][0].where).toEqual({
      runId: "run-1",
      id: { not: "ap-1" },
      status: "PENDING",
      type: { not: "HANDOFF" },
      run: { pipeline: { company: { tenantId: "tenant-1" } } },
    });
    expect(tx.run.updateMany).not.toHaveBeenCalled();
  });
});
