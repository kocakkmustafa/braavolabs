import type { Request } from "express";
import { expect, it, vi } from "vitest";
import { approved, rejected } from "../../device-pairing/__tests__/audit-receipt-v1.json";
import { chainCsv, chainSelection } from "../audit-export-chain";
import { hash } from "../audit-export-csv";

const { query, audit } = vi.hoisted(() => ({ query: vi.fn(), audit: vi.fn() }));
vi.mock("../paired-approval", () => ({
  pairedAudit: audit,
  pairedTaskSource: () => ({ transaction: (fn: (tx: { $queryRaw: typeof query }) => unknown) => fn({ $queryRaw: query }) }),
}));

const stream = "a".repeat(32);
const digest = "445c226974dc7f1d571e070a94f97c31ddb82fbf709a635b950da6004cf85a38";
const head = { stream, position: 2, digest: "5073d818aae4f701ccca2744ab12febdefba25fa65c87975ae346b1438d1e763" };
const first = { stream, position: 1, count: 1, day: 21001, recordedMs: 21001 * 86400000,
  previousDay: "0".repeat(64), receipt: approved, digest, head };
const last = { ...head, count: 1, day: 21002, recordedMs: 21002 * 86400000,
  previousDay: digest, receipt: rejected, head };

async function render(anchor: unknown) {
  query.mockReset().mockResolvedValueOnce([{ link: first }]).mockResolvedValueOnce([{ link: last }])
    .mockResolvedValueOnce([{ link: anchor }]);
  audit.mockReset().mockResolvedValueOnce(approved).mockResolvedValue(rejected);
  const req = { auth: { tenantId: "tenant", userId: "actor" } } as Request;
  return chainCsv(req, { approvalIds: ["p16_" + "a".repeat(36), "p16_" + "b".repeat(36)], challenge: "0".repeat(64) });
}

it("matches the two-day v2 file and chains each masked row to its predecessor", async () => {
  const csv = (await render(last))!;
  expect(hash(csv)).toBe("b461d8de21fc7096043540802acb2adf8c1513edc882651ce47e4a99297c2d7d");
  expect(query).toHaveBeenCalledTimes(3);
  for (const value of [stream, digest, head.digest, approved.actorRef, approved.deviceRef]) {
    expect(csv).not.toContain(value);
  }
});

it("requires an independent authorized head even with a consistent earlier snapshot", async () => {
  for (const anchor of [null, { ...last, head: { ...head, digest } },
    { ...last, head: { ...head, position: 3 } }, { ...last, receipt: approved }]) {
    expect(await render(anchor)).toBeNull();
    expect(query).toHaveBeenCalledTimes(3);
  }
});

it("bounds the number of distinct known IDs before database work", () => {
  const ids = Array.from({ length: 65 }, (_, i) => "p16_" + i.toString().padStart(36, "0"));
  const accepts = (n: number) => chainSelection.safeParse({
    approvalIds: ids.slice(0, n), challenge: "0".repeat(64),
  }).success;
  expect([1, 2, 64, 65].map(accepts)).toEqual([false, true, true, false]);
});
