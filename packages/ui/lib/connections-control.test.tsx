import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CONTROL_WORDS, ControlConfirm, controlFailureKey } from "../components/connections/ControlConfirm";
import type { ExternalControlReview, ReviewedControl } from "./api";

const dir = resolve(__dirname, "../messages");
const locales = readdirSync(dir).filter(f => f.endsWith(".json")).map(f => [f.slice(0, -5), JSON.parse(readFileSync(resolve(dir, f), "utf8"))] as const);
const page = readFileSync(resolve(__dirname, "../app/connections/page.tsx"), "utf8");
const review = (type: ReviewedControl, platform = "N8N"): ExternalControlReview => ({
  reviewId: "r", type, targetId: "1", expiresAt: "2026-12-24T12:00:00Z", platform, label: "Shop", execution: null, reasonRequired: type === "STOP",
});
const show = (type: ReviewedControl, locale: string, messages: Record<string, unknown>, platform?: string) => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
    <ControlConfirm review={review(type, platform)} name="Orders" onAnswer={() => {}} />
  </NextIntlClientProvider>);

describe("a person's control of a connected automation (OTO-03)", () => {
  it.each(locales)("%s: every question names the action, its effect and the target", (locale, messages) => {
    const copy = messages.app.connections;
    for (const type of Object.keys(CONTROL_WORDS) as ReviewedControl[]) {
      const html = show(type, locale, messages);
      const words = CONTROL_WORDS[type];
      for (const key of [words.ask, words.effect, words.verb]) expect(html, `${type} ${key}`).toContain(copy[key].replaceAll("'", "&#x27;"));
      expect(html).toContain("Orders");
      if (words.make) {
        const note = copy[words.make].replaceAll("'", "&#x27;");
        expect(html).not.toContain(note);
        expect(show(type, locale, messages, "MAKE")).toContain(note);
      }
      expect(html.includes("<textarea")).toBe(type === "STOP");
    }
    for (const key of ["controlExpired", "controlChanged", "controlAlready", "controlUnknown", "controlNotReached", "controlRefused"]) {
      expect(copy[key], key).toBeTruthy();
    }
  });

  it("a stop cannot be confirmed without a reason, the others can", () => {
    const [, en] = locales.find(([l]) => l === "en")!;
    expect(show("STOP", "en", en)).toMatch(/<button[^>]*disabled=""[^>]*>Stop</);
    for (const type of ["PAUSE", "RESUME", "RETRY"] as const) expect(show(type, "en", en)).not.toContain('disabled=""');
  });

  it("a failure says whether something may have happened", () => {
    expect(controlFailureKey({ status: 502, code: "CONTROL_OUTCOME_UNKNOWN" })).toBe("controlUnknown");
    expect(controlFailureKey({ status: 409, code: "CONTROL_ALREADY_SENT" })).toBe("controlAlready");
    expect(controlFailureKey({ status: 409, code: "CONTROL_EXPIRED" })).toBe("controlExpired");
    expect(controlFailureKey({ status: 502, code: "CONTROL_NOT_REACHED" })).toBe("controlNotReached");
    expect(controlFailureKey({ status: 409, code: "CONTROL_REFUSED" })).toBe("controlChanged");
    expect(controlFailureKey({ status: 409 })).toBe("controlChanged");
    expect(controlFailureKey({ status: 502, code: "CONTROL_REFUSED" })).toBe("controlRefused");
    for (const other of [{ status: 403 }, new Error("x"), null, "x"]) expect(controlFailureKey(other)).toBeNull();
  });

  it("the page draws a button only from what the server says this person can do", () => {
    expect(page).not.toMatch(/capabilities\?\.(trigger|pauseResume)/);
    expect(page).toContain("c.controls?.TRIGGER");
    expect(page).toContain('c.controls?.[w.active ? "PAUSE" : "RESUME"]');
    expect(page).toContain("(r.actions ?? []).map");
  });

  it("a button that asks first stays reachable while it works, and cannot be pressed twice", () => {
    // A disabled button loses the keyboard: after the question it would not come back.
    const asking = page.match(/<button(?:(?!<\/button>)[\s\S])*?=> press\([\s\S]*?>/g)!;
    expect(asking).toHaveLength(4);
    for (const button of asking) {
      expect(button).toContain("aria-disabled={ctlBusy === c.id}");
      expect(button).not.toMatch(/\sdisabled=\{[^}]*ctlBusy/);
    }
    expect(page).toMatch(/async function press\([^)]*\) \{\s*(?:\/\/[^\n]*\s*)?if \(ctlBusy === id\) return;\s*opener\.current = document\.activeElement/);
    expect(page).toMatch(/if \(!asked\) returnFocus\(opener\.current\);\s*\}, \[asked\]\);/);
  });
});
