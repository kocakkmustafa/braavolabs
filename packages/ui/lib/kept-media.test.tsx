/** The kept pictures, sounds and videos of a run: what counts as one, what it says in every language, and what is drawn before a file came. */
import React from "react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import ApprovalReading from "../components/approvals/ApprovalReading";
import KeptMedia from "../components/runs/KeptMedia";
import { hiddenFields } from "./approvalReading";
import { fileType, keptMedia, mediaIdOf, whyNot } from "./kept-media";

const dir = join(__dirname, "..", "messages");
const messages = Object.fromEntries(readdirSync(dir).map((f) => [f.replace(".json", ""), JSON.parse(readFileSync(join(dir, f), "utf8"))]));
const until = "2027-01-30T10:00:00.000Z";
const call = (toolName: string, mediaId: unknown, more: object = {}) => ({ id: "t", toolName, status: "COMPLETED", output: { mediaId, expiresAt: until, imageUrl: "https://elsewhere.example/x.jpg" }, ...more });
const run = (...toolCalls: unknown[]) => ({ id: "r1", steps: [{ name: "Make it", toolCalls }] });
const html = (node: React.ReactNode, locale = "en") => renderToStaticMarkup(<NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">{node}</NextIntlClientProvider>);

describe("the kept files of a run", () => {
  it("lists what the three tools kept, in their order and each once", () => {
    expect(keptMedia({ steps: [{ name: "A", toolCalls: [call("generate_image", "p1"), call("text_to_speech", "s1")] }, { name: "B", toolCalls: [call("generate_image", "p1"), call("generate_video", "v1", { output: { mediaId: "v1", taskId: "x" } })] }] }))
      .toEqual([{ id: "p1", kind: "picture", step: "A", until }, { id: "s1", kind: "sound", step: "A", until }, { id: "v1", kind: "video", step: "B", until: null }]);
  });

  it("takes no other tool, no call that did not end well, no odd id and no odd run", () => {
    expect(keptMedia(run(call("web_search", "p1"), call("toString", "p1"), call("generate_image", "p1", { status: "FAILED" }), call("generate_image", "../users/me"), call("generate_image", 7), call("generate_image", "p1", { output: null }), null))).toEqual([]);
    for (const odd of [null, undefined, "x", {}, { steps: "x" }, { steps: [null, { toolCalls: "x" }] }]) expect(keptMedia(odd)).toEqual([]);
    expect(html(<KeptMedia run={run()} />)).toBe("");
    for (const id of ["", "a/b", "a?b", "a".repeat(65), null]) expect(mediaIdOf({ mediaId: id })).toBeNull();
  });

  it("opens only the three types that are kept", () => {
    const type = (t: string) => fileType(new Blob(["x"], { type: t }))?.kind ?? null;
    expect([type("image/jpeg"), type("audio/mpeg"), type("video/mp4; codecs=x")]).toEqual(["picture", "sound", "video"]);
    for (const other of ["text/html", "image/svg+xml", "", "constructor"]) expect(type(other)).toBeNull();
  });

  it("tells a file that is being made from one that will not come, is gone, or was not reached", () => {
    expect([whyNot({ status: 409, code: "MEDIA_NOT_READY" }), whyNot({ status: 410, code: "MEDIA_FAILED" }), whyNot({ status: 410, code: "MEDIA_FAILED", mediaReason: "TOO_LARGE" }), whyNot({ status: 410, code: "MEDIA_FAILED", mediaReason: { a: 1 } }), whyNot({ status: 404 }), whyNot({ status: 500 }), whyNot(new TypeError()), whyNot(null)]).toEqual(["making", "failed", "tooLarge", "failed", "gone", "error", "error", "error"]);
  });

  it("has every word in every language, and draws no address from outside", () => {
    const en = messages.en.app.keptMedia;
    for (const locale of Object.keys(messages)) {
      const words = messages[locale].app.keptMedia as Record<string, string>;
      expect(Object.keys(words)).toEqual(Object.keys(en));
      if (locale !== "en") for (const key of Object.keys(en)) if (key !== "video") expect(words[key], `${locale} ${key}`).not.toBe(en[key]);
      expect(new Set([words.making, words.failed, words.tooLarge, words.gone, words.error, words.loading]).size, locale).toBe(6);
      const out = html(<KeptMedia run={run(call("generate_image", "p1"), call("text_to_speech", "s1"), call("generate_video", "v1"))} />, locale);
      for (const key of ["title", "note", "picture", "sound", "video", "listen", "watch", "loading"]) expect(out, `${locale} ${key}`).toContain(words[key]);
      expect(out.match(/data-state="[a-z]+"/g)).toEqual(['data-state="loading"', 'data-state="idle"', 'data-state="idle"']);
      expect(out).not.toMatch(/elsewhere|<img|<audio|<video/);
    }
  });
});

describe("an approval that uses a kept file", () => {
  const asks = (artifact: object) => ({ id: "a1", type: "TOOL", details: { dataTransferStructured: { kind: "input_fields", fields: ["platform", "text", "mediaId"] } }, artifact: { kind: "social_post", body: "Hello", source: "action", shows: ["text"], ...artifact } });
  const draw = (artifact: object) => html(<ApprovalReading approval={asks(artifact)} t={(key) => key} />);
  it("draws it and no longer names its field as unseen", () => {
    expect(draw({ mediaId: "p1" })).toContain("kept-media-file");
    expect(hiddenFields(asks({ mediaId: "p1" }))).toEqual({ names: ["platform"], more: 0 });
  });
  it("names the field where there is nothing to draw, or the content is only guessed", () => {
    for (const none of [{}, { mediaId: "../x" }, { mediaId: "p1", guessed: true }]) {
      expect(draw(none)).not.toContain("kept-media-file");
      expect(hiddenFields(asks(none))!.names).toContain("mediaId");
    }
  });
});
