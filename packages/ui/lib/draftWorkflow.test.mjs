import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { draftActions, draftTimeLabel, previewDraftContent } from "./draftWorkflow.ts";

test("only a selected tenant's active pending draft offers approval and actual email send", () => {
  const company = { id: "company-1", status: "ACTIVE" };
  assert.deepEqual(draftActions({ companyId: "company-1", status: "PENDING", type: "EMAIL" }, company), {
    approve: true, send: true, reject: true,
  });
  assert.deepEqual(draftActions({ companyId: "company-1", status: "PENDING", type: "SOCIAL_POST" }, company), {
    approve: true, send: false, reject: true,
  });
  assert.deepEqual(draftActions({ companyId: "other-tenant-company", status: "PENDING", type: "EMAIL" }, company), {
    approve: false, send: false, reject: false,
  });
});

test("inactive companies and terminal drafts never offer approval or send", () => {
  for (const status of ["DRAFT", "PAUSED", "ARCHIVED"]) {
    assert.deepEqual(draftActions(
      { companyId: "company-1", status: "PENDING", type: "EMAIL" },
      { id: "company-1", status },
    ), { approve: false, send: false, reject: true });
  }
  for (const status of ["APPROVED", "PUBLISHED", "REJECTED", "ARCHIVED"]) {
    assert.deepEqual(draftActions(
      { companyId: "company-1", status, type: "EMAIL" },
      { id: "company-1", status: "ACTIVE" },
    ), { approve: false, send: false, reject: false });
  }
  assert.deepEqual(draftActions(null, { id: "company-1", status: "ACTIVE" }), {
    approve: false, send: false, reject: false,
  });
});

test("preview displays authored body and hashtags without recipient or metadata", () => {
  assert.equal(previewDraftContent({
    to: "private@example.com", subject: "Internal subject", body: " Hello ",
    hashtags: ["one", "#two", 42, ""], metadata: { secret: "private" },
  }), "Hello\n\n#one #two");
  assert.equal(previewDraftContent({ text: "Social copy" }), "Social copy");
  assert.equal(previewDraftContent("Plain content"), "Plain content");
});

test("malformed content has no JSON fallback or private-field leak", () => {
  for (const value of [null, [], 42, { to: "private@example.com" }, { body: { secret: "private" } }, { body: "  " }]) {
    assert.equal(previewDraftContent(value), null);
  }
});

test("the time of a draft is called a wish, after the approval too, in every language", () => {
  assert.equal(draftTimeLabel("APPROVED"), "app.drafts.approvedTimeLabel");
  assert.equal(draftTimeLabel("PUBLISHED"), "app.drafts.timeLabel");
  for (const status of ["PENDING", "REJECTED", "ARCHIVED", undefined]) assert.equal(draftTimeLabel(status), "app.drafts.wishedLabel");
  const dir = new URL("../messages/", import.meta.url);
  const files = readdirSync(dir).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 15);
  for (const file of files) {
    const { wishedLabel, approvedTimeLabel, timeLabel, scheduledLabel } = JSON.parse(readFileSync(new URL(file, dir), "utf8")).app.drafts;
    assert.ok(wishedLabel && approvedTimeLabel && timeLabel, file);
    assert.equal(new Set([wishedLabel, approvedTimeLabel, timeLabel]).size, 3, file);
    // Nothing publishes a draft at its time, so no text calls it scheduled.
    assert.equal(scheduledLabel, undefined, file);
  }
  assert.match(readFileSync(new URL("../app/drafts/page.tsx", import.meta.url), "utf8"), /t\(draftTimeLabel\(activeDraft\.status\)\)/);
});
