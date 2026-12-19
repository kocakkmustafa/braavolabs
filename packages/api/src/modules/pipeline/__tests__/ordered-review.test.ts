import { expect, it, vi } from "vitest";
vi.mock("../../../lib/db", () => ({ prisma: {} }));
vi.mock("../../../services/push", () => ({}));
vi.mock("../../run/transition", () => ({}));
import { buildStepAction, requireStepApproval, stepRequiresApproval } from "../step-approval";

it("never routes named or malformed selections through generic or owner-only approval", async () => {
  for (const orderedApprovers of [null, false, [], ["reviewer"]]) {
    const config = { orderedApprovers };
    const input = { tenantId: "t", runId: "r", stepIndex: 0, stepName: "check", agentRole: "writer", config };
    expect(stepRequiresApproval(config)).toBe(true);
    expect(() => buildStepAction(input)).toThrow("Ordered review required");
    await expect(requireStepApproval(input)).resolves.toMatchObject({ proceed: false, reason: "gate_unavailable" });
  }
});
