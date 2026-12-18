import { expect, it } from "vitest";
import { goalQuery, lookupGoal } from "../goal-verification";

const auth = { tenantId: "tenant", userId: "owner" };
const binding = { goalId: "gl_12345678-1234-4123-8123-123456789abc", companyId: "company", revision: "a".repeat(64) };
const query = { ...binding, nonce: "b".repeat(64) };
const row = { ...binding, ...auth, verifierId: "reviewer", evidenceSha256: "c".repeat(64),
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
  { expiresAt: Date.now()+300000 }, { evidenceSha256: "" }])("rejects %j", async patch => {
  expect(await lookupGoal(auth, query, async () => JSON.stringify({ ...row, ...patch }))).toBeNull();
});
