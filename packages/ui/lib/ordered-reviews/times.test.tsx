import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

// EKP-08: a review is open for a day or longer, so its deadline and its signatures name the day. The pages run with their own
// formatting; only what was read from the server is put in place, because nothing is fetched while a page is drawn as text.
const held = vi.hoisted(() => ({ token: "", data: undefined as unknown }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const useState = (initial: any) => initial && typeof initial === "object" && "load" in initial
    ? [{ token: held.token, load: { status: "ready", data: held.data } }, () => {}] : actual.useState(initial);
  return { ...actual, default: { ...actual, useState }, useState };
});
vi.mock("next/link", () => ({ default: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a> }));
vi.mock("../useAuthGuard", () => ({ useAuthGuard: () => ({ token: held.token, hydrated: true }) }));

import { OrderedReviewList, OrderedReviewPage } from "../../components/ordered-reviews/OrderedReviews";
import { currentTimeZone, formatDateTime, locales } from "../../i18n/locales";

const signedAt = "2026-12-23T10:00:00.000Z", endedAt = "2026-12-22T09:30:00.000Z", expiresAt = "2026-12-26T13:00:00.000Z";
const draw = (page: React.ReactElement, locale: string, data: unknown) => {
  held.token = randomUUID(); held.data = data;
  const messages = JSON.parse(readFileSync(new URL(`../../messages/${locale}.json`, import.meta.url), "utf8"));
  return renderToStaticMarkup(<NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">{page}</NextIntlClientProvider>);
};
const written = (html: string, at: string, locale: string) => {
  for (const style of [{ dateStyle: "medium" }, { timeStyle: "short" }] as const) {
    const part = formatDateTime(at, locale, { timeZone: currentTimeZone(), ...style });
    expect(html, `${locale} ${part}`).toContain(renderToStaticMarkup(<>{part}</>));
  }
};

describe.each(locales)("dates of ordered reviews, %s", (locale) => {
  it("the list says on which day a review closes", () => {
    written(draw(<OrderedReviewList />, locale, { more: false, items: [{ runId: "r", stepIndex: 0, position: 1, reviewerCount: 2, stepName: "publish",
      pipelineName: "News", companyName: "Acme", runStatus: "WAITING_APPROVAL", expiresAt, myTurn: false, requester: false }] }), expiresAt, locale);
  });
  it("OTO-02: a review that waits without an end names no time", () => {
    const html = draw(<OrderedReviewList />, locale, { more: false, items: [{ runId: "r", stepIndex: 0, position: 1, reviewerCount: 2, stepName: "publish",
      pipelineName: "News", companyName: "Acme", runStatus: "WAITING_APPROVAL", expiresAt: null, myTurn: false, requester: false }] });
    expect(html).toContain("publish");
    expect(html).not.toMatch(/\d[:.]\d{2}/);
  });
  it("one review names the day of its deadline, of a signature and of an earlier attempt", () => {
    const html = draw(<OrderedReviewPage runId="r" />, locale, {
      runId: "r", stepIndex: 0, position: 1, reviewerCount: 2, attempt: 2, step: { name: "publish", agentRole: "writer", config: {} }, agent: { tools: [] },
      companyName: "Acme", inputFrom: [], input: { text: "abc", length: 3, cut: false, redacted: false, sha256: null }, memory: [], connectors: [],
      models: { mode: "CASCADE", autoSelection: false, localEngine: false, ownerProviders: [], providers: [] },
      earlierAttempts: [{ endedAt, tools: [{ name: "send_email", status: "COMPLETED" }] }], requester: { userId: "u0", name: "Ada" },
      reviewers: [{ userId: "u1", name: "Bo", decision: "APPROVED", at: signedAt }, { userId: "u2", name: "Cem", decision: null, at: null }],
      runStatus: "WAITING_APPROVAL", state: "waiting", outdated: false, changed: false, myTurn: false, expiresAt,
    });
    for (const at of [expiresAt, signedAt, endedAt]) written(html, at, locale);
  });
});
