import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { goalQuery, lookupGoal, readPosture } from "../goal-verification";

const auth = { tenantId: "tenant", userId: "owner" };
const budgetPosture = JSON.stringify({ version: "budget-posture-v2", companyId: "platform" });
const binding = { version: "goal-verification.v2" as const, goalId: "gl_12345678-1234-4123-8123-123456789abc", companyId: "company", revision: "a".repeat(64) };
const query = { ...binding, nonce: "b".repeat(64), budgetPosture };
const row = { ...binding, ...auth, budgetSha256: createHash("sha256").update(budgetPosture).digest("hex"), verifierId: "reviewer", evidenceSha256: "c".repeat(64),
  issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60000, verdict: "pass" };

it("never accepts a client verdict or identity", () => {
  expect(goalQuery.parse(query)).toEqual(query);
  for (const extra of [{ verdict: "pass" }, auth, { revision: "short" }])
    expect(goalQuery.safeParse({ ...query, ...extra }).success).toBe(false);
});

it("re-reads one current slot on replacement and revocation", async () => {
  let current = JSON.stringify(row);
  const paths = new Set<string>();
  const read = async (path: string) => { paths.add(path); return current; };
  expect(await lookupGoal(auth, query, read)).toEqual({ ...row, nonce: query.nonce });
  const revision = "d".repeat(64);
  current = JSON.stringify({ ...row, revision });
  expect(await lookupGoal(auth, query, read)).toBeNull();
  expect(await lookupGoal(auth, { ...query, revision }, read)).toBeTruthy();
  current = "revoked";
  expect(await lookupGoal(auth, query, read)).toBeNull();
  expect(paths.size).toBe(1);
  expect(await lookupGoal(auth, query, async () => { throw Error(); })).toBeNull();
});

it.each([{ userId: "other" }, { tenantId: "other" }, { companyId: "other" },
  { goalId: binding.goalId.replace("1","2") }, { verdict: "fail" }, { revoked: true },
  { verifierId: "owner" }, { issuedAt: Date.now()+30000 }, { expiresAt: Date.now() },
  { expiresAt: Date.now()+300000 }, { evidenceSha256: "" },
  { budgetSha256: "d".repeat(64) }, { budgetSha256: undefined }, { version: "goal-verification.v1" }, { version: undefined }])("rejects %j", async patch => {
  expect(await lookupGoal(auth, query, async () => JSON.stringify({ ...row, ...patch }))).toBeNull();
});

it("refuses an old client, one without a posture, and one whose posture differs from the reviewed one", async () => {
  const { version: _v, budgetPosture: _p, ...v1 } = query;
  for (const old of [v1, { ...v1, budgetPosture }, { ...v1, version: query.version }, { ...query, version: "goal-verification.v1" }, { ...query, budgetPosture: "" }])
    expect(goalQuery.safeParse(old).success).toBe(false);
  expect(await lookupGoal(auth, { ...query, budgetPosture: `${budgetPosture} ` }, async () => JSON.stringify(row))).toBeNull();
});

it("reads only a JSON object that names a company", () => {
  expect(readPosture(budgetPosture)).toMatchObject({ companyId: "platform" });
  for (const text of ["", "{", "null", "[]", "1", "{}", '{"companyId":1}', '{"companyId":{"not":""}}']) expect(readPosture(text)).toBeNull();
});
