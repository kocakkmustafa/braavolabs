import { expect, it } from "vitest";
import { checkCommitted, type Committed } from "./store-contract";

// Mutation tests of the assertion helper only. No adapter or transaction simulation.
const call = { tenantId: "tenant", callId: "a", binding: "bound" };
const hold = { callId: "a", binding: "bound", maximum: 6000n, state: "settled", actual: 3000n } as const;
const posted: Committed = { open: 0n, spent: 3000n, postings: 1, holds: [hold] };
it("accepts clean rollback and exact committed settlement snapshots", () => {
  checkCommitted({ open: 0n, spent: 0n, postings: 0, holds: [] });
  checkCommitted(posted, call, "settled");
});
it.each([
  { open: 6000n },
  { spent: 0n },
  { postings: 2 },
  { holds: [] },
  { holds: [hold, hold] },
  { holds: [{ ...hold, actual: 2999n }] },
  { holds: [{ ...hold, callId: "b" }] },
  { holds: [{ ...hold, binding: "other" }] },
  { holds: [{ ...hold, maximum: 5999n }] },
])("rejects corrupted committed evidence %#", (patch) => {
  expect(() => checkCommitted({ ...posted, ...patch }, call, "settled")).toThrow();
});
