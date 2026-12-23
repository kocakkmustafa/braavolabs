import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TeamSeatsPanel from "../components/plan/TeamSeatsPanel";
import { api, API_BASE, type TeamSeats } from "./api";
import { useAppStore } from "./store";

const MESSAGES = join(__dirname, "../messages");
const messages = (locale: string) => JSON.parse(readFileSync(join(MESSAGES, `${locale}.json`), "utf8"));
const draw = (initial: TeamSeats | null, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="UTC">
    <TeamSeatsPanel token="t" initial={initial} />
  </NextIntlClientProvider>);

const own: TeamSeats = { state: "team-active", revision: 3, capacity: 2, hasSeat: true, canStart: true, canAssign: false, monthlyUsdEstimate: null };
const managed: TeamSeats = {
  ...own, stripeQuantity: 2, members: [
    { id: "a", name: "Ada", email: "a@example.test", seat: "active", purchaser: true },
    { id: "b", name: null, email: "b@example.test", seat: "active", purchaser: false },
    { id: "c", name: "Cem", email: "c@example.test", seat: "none", purchaser: false },
  ],
};

describe("Team seat panel", () => {
  it("shows nothing before an answer (also a 404 with the switch off) and nothing for another plan", () => {
    expect(draw(null)).toBe("");
    expect(draw({ ...managed, state: "not-team" })).toBe("");
  });

  it("a member sees the own seat, no list, no button and no price", () => {
    const html = draw(own);
    expect(html).toContain("You have a seat.");
    expect(html).not.toMatch(/<button|<li|<input|\$/);
    expect(draw({ ...own, hasSeat: false, canStart: false })).toContain("You have no seat.");
    const uncounted = draw({ ...own, hasSeat: false, capacity: null });
    expect(uncounted).toContain("everybody keeps working");
    expect(uncounted).not.toContain("You have no seat.");
  });

  it("a manager sees every member; the buyer's seat has no button; a full plan locks giving", () => {
    const html = draw(managed);
    const giveLocked = (text: string) => (text.match(/<button[^>]*>/g) ?? [])
      .some((tag) => tag.includes('aria-label="Give Cem a seat"') && tag.includes('disabled=""'));
    expect(html).toContain("2 of 2 seats in use.");
    expect(html.match(/<li/g)).toHaveLength(3);
    expect(html).toContain('aria-label="Take the seat of b@example.test away"');
    expect(html).not.toContain("the seat of Ada");
    expect(giveLocked(html)).toBe(true);
    expect(giveLocked(draw({ ...managed, canAssign: true }))).toBe(false);
    expect(html).not.toContain("$");
    expect(draw({ ...managed, monthlyUsdEstimate: 12 })).toContain("$12.00");
  });

  it("an unknown number of seats is said, and only Stripe seats can be bought here", () => {
    expect(draw({ ...managed, capacity: null })).toContain("not known yet");
    expect(draw(managed)).toContain("<input");
    expect(draw({ ...managed, stripeQuantity: null })).not.toContain("<input");
  });

  it("is complete in all 15 languages", () => {
    const files = readdirSync(MESSAGES).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    expect(files).toHaveLength(15);
    const en = messages("en").app.billing.seats as Record<string, string>;
    const holes = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
    for (const locale of files) {
      const texts = messages(locale).app.billing.seats as Record<string, string>;
      expect(Object.keys(texts), locale).toEqual(Object.keys(en));
      for (const key of Object.keys(en)) {
        expect(texts[key]!.trim(), `${locale} ${key}`).not.toBe("");
        expect(holes(texts[key]!), `${locale} ${key}`).toEqual(holes(en[key]!));
      }
      if (locale !== "en") expect(texts.youHaveNot, locale).not.toBe(en.youHaveNot);
      expect(draw(managed, locale).match(/<li/g), locale).toHaveLength(3);
    }
  });
});

describe("Team seat calls", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockImplementation(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({ token: "t" });
  });
  afterEach(() => { vi.unstubAllGlobals(); useAppStore.setState({ token: null }); });

  it("a change names the revision, a purchase the number that was on screen", async () => {
    await api.teamSeats("t");
    await api.changeTeamSeats("t", 3, [{ action: "assign", userId: "c" }]);
    await api.changeTeamSeatQuantity("t", 5, 2);
    await api.refreshTeamSeats("t");
    expect(fetchMock.mock.calls.map(([url, init]) =>
      [init?.method ?? "GET", String(url).slice(API_BASE.length), init?.body ? JSON.parse(init.body) : null])).toEqual([
      ["GET", "/billing/seats", null],
      ["POST", "/billing/seats", { revision: 3, changes: [{ action: "assign", userId: "c" }] }],
      ["POST", "/billing/seats/quantity", { quantity: 5, expectedQuantity: 2 }],
      ["POST", "/billing/seats/refresh", null],
    ]);
  });
});
