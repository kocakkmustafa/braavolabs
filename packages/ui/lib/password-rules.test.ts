/** The page and the server take the same passwords. The server's rule is read from its source: its module needs a database. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PASSWORD_MAX, PASSWORD_MIN, unmetPasswordRules } from "./password-rules";

const source = readFileSync(join(__dirname, "../../api/src/modules/auth/auth.router.ts"), "utf8");
const schema = source.slice(source.indexOf("export const resetSchema"));
const rule = schema.slice(0, schema.indexOf("});")).match(/z\.string\(\)\.min\((\d+)\)\.max\((\d+)\)\.regex\(\/(.+)\/, "/)!;

it("the limits are the server's", () => {
  expect([Number(rule[1]), Number(rule[2])]).toEqual([PASSWORD_MIN, PASSWORD_MAX]);
});

it("a value has no unmet rule exactly when the server takes it", () => {
  const taken = (v: string) => v.length >= Number(rule[1]) && v.length <= Number(rule[2]) && new RegExp(rule[3]).test(v);
  const parts = ["", "a", "B", "3", "!", " ", "Ç", "ç", "٣", "字"];
  const seen = { yes: 0, no: 0 };
  for (const a of parts) for (const b of parts) for (const c of parts) for (const times of [1, 2, 3, 8, 42, 43]) {
    const v = (a + b + c).repeat(times);
    expect(unmetPasswordRules(v).length === 0, JSON.stringify(v)).toBe(taken(v));
    seen[taken(v) ? "yes" : "no"]++;
  }
  expect(seen.yes).toBeGreaterThan(10);
  expect(seen.no).toBeGreaterThan(10);
});
