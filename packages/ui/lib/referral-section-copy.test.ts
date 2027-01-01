import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = fileURLToPath(new URL("../messages/", import.meta.url));
const codes = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
const load = (code: string) => JSON.parse(readFileSync(`${dir}${code}.json`, "utf8"));
const page = readFileSync(fileURLToPath(new URL("../app/settings/page.tsx", import.meta.url)), "utf8");
const section = page.slice(page.indexOf("{/* ── Referral"), page.indexOf("{/* ── Danger zone ── */}\n            {active"));

// Every text the section names, read from its source so that a text added later is checked too.
const keys = [...section.matchAll(/\b(uiText|runtimeCopy|t)\("([^"]+)"/g)].map(([, from, key]) =>
  from === "uiText" ? `uiCopy.${key}` : from === "runtimeCopy" ? `runtime.${key}` : key!);
const text = (messages: any, key: string): string => key.split(".").reduce((node, part) => node?.[part], messages);

const REWARD = /\d|bonus|reward|\bruns?\b|ödül|çalıştırma|recompens|premi|belohnung|prämie|imbalan|récompens|ricompens|hadiah|nagrod|مكاف|보상|보너스|報酬|特典|ボーナス|奖励|इनाम|पुरस्कार|बोनस/i;

describe("referral section", () => {
  it("shows the two counts of people and its own sentence after a redeem", () => {
    expect(keys).toContain("app.settings.referralAccepted");
    expect([...section.matchAll(/value: referral\.stats\.(\w+)/g)].map((m) => m[1])).toEqual(["totalReferred", "converted"]);
    expect(section).not.toMatch(/res\.reward/);
  });

  it.each(codes)("%s names no bonus, run count or reward", (code) => {
    const messages = load(code);
    for (const key of keys) {
      expect(text(messages, key), key).toEqual(expect.any(String));
      expect(text(messages, key), key).not.toMatch(REWARD);
    }
  });
});
