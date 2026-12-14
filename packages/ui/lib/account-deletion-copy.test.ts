import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// BRA-122: the Terms section 9, the public account-deletion page and the app
// deletion flow must tell the same story as DELETE /api/v1/users/me:
// the in-app deletion is immediate and irreversible, and a store subscription
// (Apple / Google) is cancelled by the user in the store, not by deleting the account.

const dir = fileURLToPath(new URL("../messages/", import.meta.url));
const codes = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
const load = (code: string) => JSON.parse(readFileSync(`${dir}${code}.json`, "utf8"));

const termsDeletion = (m: any): string => m.static.legal.terms.sections[8].body;
const pageInApp = (m: any): string => m.uiCopy.m29f4515a2181;
const pageSubscription = (m: any): string => m.uiCopy.m262a258637ac;

describe("account deletion copy (BRA-122)", () => {
  const en = load("en");

  it("terms section 9 states immediate, irreversible in-app deletion and separate store cancellation", () => {
    const body = termsDeletion(en);
    expect(body).toMatch(/immediately/i);
    expect(body).toMatch(/cannot be undone/i);
    expect(body).toMatch(/App Store or Google Play/);
  });

  it("deletion page no longer denies the in-app deletion control", () => {
    const body = pageInApp(en);
    expect(body).not.toMatch(/promise an in-app deletion control/i);
    expect(body).toMatch(/in the app/i);
    expect(body).toMatch(/immediately/i);
  });

  it("deletion page tells users to cancel store subscriptions in the store", () => {
    const body = pageSubscription(en);
    expect(body).not.toMatch(/without claiming a store or in-app flow/i);
    expect(body).toMatch(/App Store or Google Play/);
    expect(body).toMatch(/cancel/i);
  });

  it.each(codes)("%s carries the store-cancellation fact on both surfaces", (code) => {
    const m = load(code);
    expect(termsDeletion(m)).toMatch(/App Store/);
    expect(termsDeletion(m)).toMatch(/Google Play/);
    expect(pageSubscription(m)).toMatch(/App Store/);
    expect(pageSubscription(m)).toMatch(/Google Play/);
  });
});
