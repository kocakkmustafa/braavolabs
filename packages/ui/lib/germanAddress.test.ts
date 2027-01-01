/** German addresses the reader with "du". The legal texts are worded separately and are not read here. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => JSON.parse(readFileSync(join(__dirname, file), "utf8"));
const LEGAL = /^(static|surface)\.legal(\.|$)/;
const FORMAL = /\b(Sie|Ihr|Ihre|Ihrem|Ihren|Ihrer|Ihres|Ihnen)\b/;

/** Sentences that begin with "Sie" or "Ihr" and mean "it", "its", "they" or "their". A new one is added on purpose. */
const NOT_THE_READER: Record<string, string[]> = {
  "app.egress.removed": ["Sie kann nicht mehr"],
  "app.runDetail.steerHelp": ["Sie wird beim"],
  "app.pipelineDetail.reviewers.note": ["Sie unterschreiben nacheinander"],
  "app.connections.effectPause": ["Sie startet von selbst"],
  "app.connections.effectResume": ["Sie läuft wieder"],
  "app.revisions.restoreFrozen": ["Ihre Schritte sind"],
  "app.revisions.restoreInvalid": ["Sie hat keine"],
  "app.approvalCenter.danger.body": ["Sie gibt Geld"],
  "app.orderedReviews.unavailable": ["Sie ist beendet"],
  "app.orderedReviews.outdated": ["Sie kann nicht mehr"],
  "auth.secondStep.codesNote": ["Sie werden einmal"],
  "uiCopy.m6d6f7b3433d5": ["Sie steht dafür"],
  "uiCopy.m292e9193635f": ["Sie werden für"],
  "content.docs.concepts.blocks.5.text": ["Ihre Abdeckung"],
  "content.docs.byok-and-providers.blocks.4.text": ["Ihr Schutz"],
  "content.docs.faq.blocks.0.items.6.a": ["Ihre Namen"],
  "content.blog.five-risk-stops-explained.body": ["Sie kann weder"],
  "content.blog.pocket-steering.body": ["Ihre Kernaktionen"],
  "content.blog.shipping-ask-user.body": ["Sie sollte eine"],
  "surface.error.timeout": ["Ihr Ausgang"],
  "surface.refusal.stoppedAnswerNote": ["Sie kann unvollständig"],
  "surface.refusal.failedAnswerNote": ["Sie kann unvollständig"],
};

function texts(value: unknown, path: string[] = []): [string, string][] {
  if (typeof value === "string") return [[path.join("."), value]];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, next]) => texts(next, [...path, key]));
}

/** Sentences with a formal word, without those listed above. Only the first word of a sentence is excused. */
function formal(key: string, text: string, used: Set<string>): string[] {
  return text.split(/(?<=[.!?:])\s+|\n+/).filter(sentence => {
    const start = NOT_THE_READER[key]?.find(allowed => sentence.startsWith(allowed));
    if (start) used.add(`${key} ${start}`);
    return FORMAL.test(start ? sentence.slice(start.length) : sentence);
  });
}

describe("German says du", () => {
  const web = texts(read("../messages/de.json")).filter(([key]) => !LEGAL.test(key));
  const server = texts(read("../../api/src/lib/notificationCopy.json").de);

  it("on the web, outside the legal texts", () => {
    const used = new Set<string>();
    const found = web.flatMap(([key, text]) => formal(key, text, used).map(sentence => `${key}: ${sentence}`));
    expect(found).toEqual([]);
    // An entry that no text needs any more is taken out of the list.
    expect([...used].sort()).toEqual(Object.entries(NOT_THE_READER).flatMap(([key, starts]) => starts.map(start => `${key} ${start}`)).sort());
  });

  it("in the mails and notifications of the server", () => {
    expect(server.length).toBeGreaterThan(50);
    expect(server.filter(([, text]) => FORMAL.test(text))).toEqual([]);
  });

  it("sees an address to the reader, also after an excused first word", () => {
    const used = new Set<string>();
    expect(formal("app.egress.removed", "Sie kann nicht mehr weg, wenn Sie das sagen.", used)).toHaveLength(1);
    expect(formal("app.other", "Prüfen Sie das.", used)).toHaveLength(1);
    expect(formal("app.other", "Prüfe das.", used)).toEqual([]);
  });
});
