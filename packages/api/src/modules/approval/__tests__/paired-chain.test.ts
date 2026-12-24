import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { approved, rejected } from "../../device-pairing/__tests__/audit-receipt-v1.json";
import { verifyPairedChain } from "../paired-chain";

const stream = "a".repeat(32);
const zero = "0".repeat(64);
const midnight = Date.UTC(2027, 1, 1);
function fixture(times: number[], stopAt = -1, watchFrom = Infinity) {
  let previous = zero;
  let previousDay = zero;
  let lastDay = -1;
  let count = 0;
  const head = { stream, position: times.length, digest: zero };
  const rows = times.map((recordedMs, i) => {
    const position = i + 1;
    const day = Math.floor(recordedMs / 86400000);
    if (day !== lastDay) {
      lastDay = day;
      previousDay = previous;
      count = 0;
    }
    count++;
    const stop = { ...approved, protocol: "braavo.stop-audit", decision: "STOPPED", receiptRef: "d".repeat(32),
      scope: { ...approved.scope, approvalRef: "e".repeat(32), actionRef: "f".repeat(32) } };
    const plain = i === stopAt ? stop : i === 0 ? approved : i === 1 ? rejected : {
      ...approved, receiptRef: "b".repeat(32), scope: { ...approved.scope, approvalRef: "c".repeat(32) },
    };
    const r = i >= watchFrom ? { ...plain, protocol: "braavo.watch-decision-audit" } : plain;
    const digest = createHash("sha256").update([
      "braavo.daily.v1", stream, position, recordedMs, day, count, previousDay, previous,
      r.protocol, 1, r.receiptRef, r.actorRef, r.deviceRef, r.sessionRef,
      r.phoneSessionRef, r.decision, r.decidedAtMs, r.scope.tenantRef, r.scope.runRef,
      r.scope.approvalRef, r.scope.actionRef,
    ].join("|")).digest("hex");
    previous = digest;
    return { stream, position, recordedMs, day, count, previousDay, receipt: r, digest, head };
  });
  head.digest = previous;
  return { rows, head };
}

it("links occupied UTC days across midnight, same milliseconds and gaps", () => {
  for (const offset of [0, 2 * 86400000]) {
    const { rows, head } = fixture([midnight - 1, midnight + offset, midnight + offset]);
    expect(verifyPairedChain(rows, head)).toBe(true);
    const [a, b, c] = rows;
    for (const invalid of [[], [b, c], [a, c], [a, b], [a, c, b], [a, b, b], [a, b, c, c],
      [a, { ...b, previousDay: zero }, c], [a, b, { ...c, count: 1 }]]) {
      expect(verifyPairedChain(invalid, head)).toBe(false);
    }
    expect(verifyPairedChain(rows, { ...head, digest: zero })).toBe(false);
  }
});

it("keeps Watch decisions in a chain of their own", () => {
  const watch = fixture([midnight, midnight + 1, midnight + 2], -1, 0);
  expect(verifyPairedChain(watch.rows, watch.head)).toBe(true);
  const mixed = fixture([midnight, midnight + 1, midnight + 2], -1, 1);
  expect(verifyPairedChain(mixed.rows, mixed.head)).toBe(false);
  // The protocol is part of the digest: a Watch link does not pass as a phone's.
  const renamed = watch.rows.map(row => ({ ...row, receipt: { ...row.receipt, protocol: "braavo.decision-audit" } }));
  expect(verifyPairedChain(renamed, watch.head)).toBe(false);
});

it("rejects edits, extra fields, unsigned stop substitution and stale anchors", () => {
  const { rows, head } = fixture([midnight, midnight + 1]);
  const [a, b] = rows;
  for (const edit of [{ decision: "APPROVED" }, { decision: "STOPPED" }, { version: 2 },
    { actorRef: stream }, { deviceRef: stream }, { decidedAtMs: 1 }, { nonce: "hidden" },
    { scope: { ...rejected.scope, actionRef: stream } }]) {
    expect(verifyPairedChain([a, { ...b, receipt: { ...rejected, ...edit } }], head)).toBe(false);
  }
  expect(verifyPairedChain(fixture([midnight]).rows, head)).toBe(false);
  const reversed = fixture([midnight, midnight - 1]);
  expect(verifyPairedChain(reversed.rows, reversed.head)).toBe(false);
});

it("chains a Stop in its own stream, rejects a mixed stream and a Stop forged from a decision", () => {
  const { rows, head } = fixture([midnight], 0);
  expect(rows[0]!.receipt).toMatchObject({ protocol: "braavo.stop-audit", decision: "STOPPED" });
  expect(verifyPairedChain(rows, head)).toBe(true);
  // A decision relabelled as a Stop, or a Stop relabelled as a decision, breaks the digest or schema.
  // The last edit is schema-valid as a decision receipt, so only the digest rejects it.
  for (const edit of [{ decision: "APPROVED" }, { protocol: "braavo.decision-audit" }, { decision: "REJECTED" },
    { protocol: "braavo.decision-audit", decision: "APPROVED" }]) {
    expect(verifyPairedChain([{ ...rows[0]!, receipt: { ...rows[0]!.receipt, ...edit } }], head)).toBe(false);
  }
  // Decisions and Stops never share a stream, even with valid digests.
  const mixed = fixture([midnight, midnight + 1, midnight + 2], 2);
  expect(verifyPairedChain(mixed.rows, mixed.head)).toBe(false);
  expect(verifyPairedChain([], head)).toBe(false);
});
