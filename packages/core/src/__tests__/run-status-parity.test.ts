/**
 * BRA-115 — Run.status has one source (@braavo/core RUN_STATUSES, exported into the shared golden
 * vectors). The 7-value union here and the Prisma enum must equal it; mobile's older 5-value copy
 * was the drift this guards against.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(join(__dirname, "../../..", rel), "utf8");
const vectors = JSON.parse(read("braavo-core/vectors/relay-contract.json"));

describe("Run.status parity", () => {
  it("core RunStatus union equals the vector list", () => {
    const union = /export type RunStatus =([\s\S]*?);/.exec(read("core/src/types/pipeline.ts"))![1];
    expect([...union.matchAll(/"([A-Z_]+)"/g)].map(m => m[1])).toEqual(vectors.constants.runStatuses);
  });

  it("Prisma RunStatus enum equals the vector list", () => {
    const body = /enum RunStatus \{([\s\S]*?)\}/.exec(read("db/prisma/schema.prisma"))![1];
    expect(body.split("\n").map(l => l.trim()).filter(l => /^[A-Z_]+$/.test(l))).toEqual(vectors.constants.runStatuses);
  });
});
