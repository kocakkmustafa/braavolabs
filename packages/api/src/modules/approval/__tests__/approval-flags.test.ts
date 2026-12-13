/**
 * BRA-111 (M-24 groundwork) — the two approval switches have ONE reader each and a pinned contract:
 * only the literal string "true" turns them on; unset / "false" / "1" / "TRUE" / "" leave them OFF
 * (prod passes neither variable today, so prod stays OFF until the value is set deliberately).
 * Both states are exercised end to end elsewhere: step gate (step-approval.test.ts, hierarchical-step-gate.test.ts)
 * and the exact-action gate on the hierarchical path (pipeline/__tests__/hierarchical-governed-tools.test.ts).
 */
import { describe, expect, it, vi } from "vitest";

// step-approval.ts imports the db/push/logger graph; only the pure readers are under test.
vi.mock("../../../lib/db", () => ({ prisma: {} }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn() }));
vi.mock("../../run/transition", () => ({ transitionRun: vi.fn() }));

import { isExactActionApprovalEnabled } from "../exact-action";
import { isStepApprovalGateEnabled } from "../../pipeline/step-approval";

const readers: Array<[string, (env: NodeJS.ProcessEnv) => boolean]> = [
  ["EXACT_ACTION_APPROVAL", isExactActionApprovalEnabled],
  ["STEP_APPROVAL_GATE", isStepApprovalGateEnabled],
];

for (const [name, read] of readers) {
  describe(name, () => {
    it('is ON only for the literal "true"', () => {
      expect(read({ [name]: "true" })).toBe(true);
    });
    it.each([[undefined], [""], ["false"], ["1"], ["TRUE"], ["True"], [" true"], ["yes"], ["on"]])("%j → OFF", (v) => {
      expect(read(v === undefined ? {} : { [name]: v })).toBe(false);
    });
    it("reads the environment at call time (no import-time capture)", () => {
      const env: NodeJS.ProcessEnv = {};
      expect(read(env)).toBe(false);
      env[name] = "true";
      expect(read(env)).toBe(true);
      env[name] = "false";
      expect(read(env)).toBe(false);
    });
  });
}
