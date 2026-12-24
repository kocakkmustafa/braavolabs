import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ComputerScopeForm } from "../components/ComputerScopeCard";
import { locales } from "../i18n/locales";
import { draftOf, scopeOf, type ComputerScopes } from "./computer-scope";

const id = "11111111-1111-4111-8111-111111111111";
const two = [{ computerId: id, enrolledAt: "2026-12-01T10:00:00.000Z" }, { computerId: id.replace(/1/g, "2"), enrolledAt: "2026-12-02T10:00:00.000Z" }];
const steps = [{ step: "write", scope: { apps: ["com.apple.Notes"], window: "Shopping" }, definition: "d1", changed: false, reads: null }, { step: "send", scope: null, definition: "d2", changed: false, reads: null }];
const draw = (found: ComputerScopes, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} timeZone="UTC" messages={JSON.parse(readFileSync(resolve(`messages/${locale}.json`), "utf8"))}
    onError={error => { throw error; }}>
    <ComputerScopeForm found={found} save={async (_step, scope) => scope} />
  </NextIntlClientProvider>);

describe("the scope of a step on a person's computer (BRA-455)", () => {
  it("reads what a person wrote and refuses what the server would refuse", () => {
    const draft = { apps: " com.apple.Notes, com.apple.mail;com.apple.Notes ", window: " Two  spaces ", computerId: "", look: false };
    expect(scopeOf(draft)).toEqual({ apps: ["com.apple.Notes", "com.apple.mail"], window: " Two  spaces " });
    expect(scopeOf({ ...draft, window: "", computerId: id })).toEqual({ apps: ["com.apple.Notes", "com.apple.mail"], computerId: id });
    for (const apps of ["", " , ", "Notes/../x", "a".repeat(201), Array.from({ length: 21 }, (_, i) => `a.b${i}`).join(",")]) expect(scopeOf({ ...draft, apps })).toBeNull();
    expect(scopeOf({ ...draft, window: "w".repeat(501) })).toBeNull();
    const stored = { apps: ["a.b", "c.d"], window: "x", computerId: id, look: true as const };
    expect(scopeOf(draftOf(stored))).toEqual(stored);
    expect(scopeOf(draftOf(null))).toBeNull();
  });
  it("shows nothing without a step an agent runs", () => expect(draw({ computers: two, steps: [] })).toBe(""));
  it("offers Remove only for a stored scope, and a computer only when there are several", () => {
    const one = draw({ computers: two.slice(0, 1), steps });
    expect(one).toContain('value="com.apple.Notes"');
    expect(one.match(/>Remove</g)).toHaveLength(1);
    expect(one).not.toContain("<select");
    expect(draw({ computers: two, steps }).match(/<select/g)).toHaveLength(2);
    // One that was named and is gone stays visible instead of silently becoming "any".
    expect(draw({ computers: [], steps: [{ step: "write", scope: { apps: ["a.b"], computerId: id }, definition: "d", changed: false, reads: null }] })).toContain("no longer connected");
  });
  it("offers looking only where the server has it on, unticked until the person ticks it", () => {
    expect(draw({ computers: two, steps })).not.toContain('type="checkbox"');
    const on = draw({ computers: two, looks: true, steps: [{ ...steps[0], scope: { apps: ["a.b"], look: true } }, steps[1]] });
    expect(on.match(/type="checkbox"/g)).toHaveLength(2);
    expect(on.match(/checked=""/g)).toHaveLength(1);
    expect(on).toContain("are not recognised");
    expect(scopeOf({ ...draftOf(null), apps: "a.b" })).toEqual({ apps: ["a.b"] });
  });
  it("says why a step can no longer ask, only for the step that changed", () => {
    expect(draw({ computers: two, steps })).not.toContain("have changed since");
    expect(draw({ computers: two, steps: [{ ...steps[0], changed: true }, steps[1]] }).match(/have changed since you allowed it/g)).toHaveLength(1);
  });
  const reads = { agent: "Ada", role: "writer", instructions: "Write <b>my</b> list", tools: ["web_search", "store_memory"], model: "", settings: '{"config":{"note":"x"}}' };
  it("shows the step and its agent as the permission covers them, opened when they changed", () => {
    const html = draw({ computers: [], steps: [{ ...steps[0], reads }] });
    for (const text of ["Ada (writer)", "Write &lt;b&gt;my&lt;/b&gt; list", "web_search, store_memory", "note"]) expect(html).toContain(text);
    expect(html).not.toContain(">Model<");
    expect(html).not.toContain("<details open");
    expect(draw({ computers: [], steps: [{ ...steps[0], reads, changed: true }] })).toContain("<details open");
  });
  it.each([...locales])("has all its words in %s", locale => expect(draw({ computers: two, looks: true, steps: steps.map(s => ({ ...s, changed: true, reads: { ...reads, model: "m" } })) }, locale)).not.toContain("computerScope"));
});
