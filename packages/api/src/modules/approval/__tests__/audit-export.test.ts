import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import vectors from "../../device-pairing/__tests__/audit-receipt-v1.json";
import { auditCsv } from "../audit-export-csv";

const challenge = "0".repeat(64);
const { approved } = vectors;

it("matches the independent CSV v1 vector including chain and final CRLF", () => {
  const csv = auditCsv(approved, challenge);
  expect(createHash("sha256").update(csv).digest("hex")).toBe("f8ad3df7f4f9f5d27a32dbb38048f3f0c7f3d49233fa77a793e2b790f59e3a9b");
  expect(csv.split("\r\n")).toHaveLength(3);
  for (const cell of csv.trim().split(/,|\r\n/)) expect(cell).toMatch(/^[A-Za-z][A-Za-z0-9_]*$/);
});

it("rejects unprojected fields, spreadsheet input and injected lines", () => {
  for (const value of ["=SUM(1)", "+2", "-1", "@x", "\tx", "x,y", "a\r\nb"]) {
    expect(() => auditCsv({ ...approved, actorRef: value }, challenge)).toThrow();
    expect(() => auditCsv(approved, value)).toThrow();
  }
  expect(() => auditCsv({ ...approved, email: "private" }, challenge)).toThrow();
  expect(() => auditCsv({ ...approved, scope: { ...approved.scope, actionHash: "private" } }, challenge)).toThrow();
});
