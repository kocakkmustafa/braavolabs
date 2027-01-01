/** BIL-08: the list "On the computer" on the page of a run: what it says in every language, and that it shows nothing else. */
import React from "react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import ComputerSteps from "../components/runs/ComputerSteps";
import { computerSteps } from "./computer-steps";

const dir = join(__dirname, "..", "messages");
const messages = Object.fromEntries(readdirSync(dir).map((f) => [f.replace(".json", ""), JSON.parse(readFileSync(join(dir, f), "utf8"))]));
const words = (locale: string) => messages[locale].app.computerSteps as Record<string, string>;
const at = "2026-12-31T10:00:00.000Z";
const line = (more: object = {}) => ({ id: `pca_${Math.random()}`, step: "Write the note", kind: "key", app: "com.apple.Notes", at, endedAt: at, result: "sent", ...more });
const run = (steps: object[], more: object = {}) => ({ id: "r1", computerSteps: { steps, ...more } });
const html = (value: unknown, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC"><ComputerSteps run={value} /></NextIntlClientProvider>);

/** The server's words (packages/api/src/modules/run/computer-steps.ts). */
const kinds = ["click", "type", "key", "scroll", "look", "open"];
const results = { waiting: "waiting", done: "done", sent: "sent", failed: "failed", declined: "declined", expired: "expired", not_started: "notStarted", stopped: "stopped",
  unknown: "unknown", looked: "looked", opened: "opened", not_shown: "notShown", no_picture: "noPicture" };

describe("the computer steps of a run", () => {
  it("draws nothing for a run without them, or for an answer that is no list", () => {
    for (const value of [null, undefined, {}, { id: "r1", steps: [] }, run([]), { computerSteps: null }, { computerSteps: { steps: "x" } }]) expect(html(value)).toBe("");
  });

  it("says kind, app, length of a text, end, step and time, in the order of the answer", () => {
    const out = html(run([line({ kind: "look", result: "looked" }), line({ kind: "type", characters: 1234 })]));
    expect(out.indexOf("Look at the app")).toBeLessThan(out.indexOf("Text (length: 1,234)"));
    for (const part of ["On the computer", "com.apple.Notes", words("en").looked, words("en").sent, "Step: Write the note", `dateTime="${at}"`]) expect(out).toContain(part);
    expect(out).not.toContain(words("en").cut.slice(0, 15));
    expect(html(run([line()], { cut: true }))).toContain("Only the newest 1 are listed.");
  });

  it("has a word of its own for every kind and every end, in every language", () => {
    for (const locale of Object.keys(messages)) {
      const w = words(locale);
      expect(Object.keys(w)).toEqual(Object.keys(words("en")));
      if (locale !== "en") for (const key of Object.keys(w)) expect(w[key], `${locale} ${key}`).not.toBe(words("en")[key]);
      const drawn = kinds.map((kind) => html(run([line({ kind, characters: 7 })]), locale).match(/<strong[^>]*>(.*?)<\/strong>/)![1]);
      expect(new Set(drawn).size, locale).toBe(kinds.length);
      expect(drawn[1], locale).toMatch(/7|٧|७/);
      const texts = Object.entries(results).map(([word, key]) => { expect(html(run([line({ result: word })]), locale), `${locale} ${word}`).toContain(w[key]); return w[key]; });
      expect(new Set(texts).size, locale).toBe(texts.length);
    }
  });

  it("a word it does not know is no success, a kind it does not know is no line, and nothing else of an answer is drawn", () => {
    expect(computerSteps(run([line({ result: "new-word" }), line({ result: "toString" })]))!.steps.map((s) => s.result)).toEqual(["unknown", "unknown"]);
    expect(computerSteps(run([line({ kind: "drag" })]))).toBeNull();
    const out = html(run([line({ kind: "type", characters: 4, value: "SECRET-TEXT", text: "SECRET-TEXT", window: "SECRET-TEXT", picture: "SECRET-TEXT" })]));
    expect(out).not.toContain("SECRET-TEXT");
    expect(out).not.toMatch(/<img|<a /);
  });
});
