import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import HomePage, { generateMetadata as homeMetadata } from "../app/page";
import PricingPage, { generateMetadata as pricingMetadata } from "../app/pricing/page";
import { locales } from "../i18n/locales";
import AppSubscribeBox, { appSubscribeCopy } from "../components/plan/AppSubscribeBox";

const context = vi.hoisted(() => ({ locale: "en" }));
const messages = (locale: string) => JSON.parse(readFileSync(new URL(`../messages/${locale}.json`, import.meta.url), "utf8"));
vi.mock("next-intl/server", () => ({
  getLocale: async () => context.locale,
  getTranslations: async (namespace: string) => createTranslator({ locale: context.locale, messages: messages(context.locale), namespace }),
}));
vi.mock("../components/LanguageSwitcher", () => ({ default: () => <select aria-label="fixture-language" /> }));

describe("actual public async pages with all fourteen message catalogs", () => {
  it.each(locales)("renders localized truthful preview and USD plans for %s", async locale => {
    context.locale = locale;
    const t = createTranslator({ locale, messages: messages(locale), namespace: "publicPreview" });
    const home = renderToStaticMarkup(await HomePage());
    const pricing = renderToStaticMarkup(await PricingPage());
    expect(home).toContain(t("homeTitle"));
    expect(pricing).toContain(t("pricingTitle"));
    // BRA-006: one "subscribe in the app" box, no Team plan, no preview/unavailable wording, no web checkout.
    expect(pricing).toContain(t("appSubscribeTitle"));
    expect(pricing).toContain(t("appSubscribeCta"));
    expect(pricing).toContain(t("appSubscribeSignedIn"));
    expect(home).toContain(t("appSubscribeTitle"));
    expect(pricing.split(t("appSubscribeTitle"))).toHaveLength(2);
    expect(pricing).toContain(`<a href="https://apps.apple.com/app/id6771440905" rel="noopener"`);
    expect(pricing).not.toMatch(/<button|checkout|api\.stripe/i);
    expect(pricing).not.toContain("$39");
    expect(pricing).not.toMatch(/Team\b/);
    expect(pricing).not.toMatch(/[\u2068]?39(?![\d])/);
    expect(home).toContain(t("inferenceFunding"));
    expect(pricing).toContain(t("inferenceFunding"));
    expect(home).not.toContain("publicPreview.");
    expect(pricing).not.toContain("publicPreview.");
    // The single price is rendered from the core plan table inside the box, once per page.
    expect(pricing).toMatch(/19[.,]99/);
    expect(pricing.match(/19[.,]99/g)).toHaveLength(1);
    expect((await homeMetadata()).description).toBe(t("homeIntro"));
    // Page metadata replaces the layout's: it states the subscription channel.
    const seo = createTranslator({ locale, messages: messages(locale), namespace: "seo" });
    expect((await pricingMetadata()).description).toBe(seo("m907e61f93ecc"));
    expect((await pricingMetadata()).description).not.toMatch(/\$39|Team/);
  });
});

describe("the box a signed-in person without a plan reads", () => {
  it.each(locales)("says where a plan is bought and links to the pricing page, with that page's own price (%s)", locale => {
    const t = createTranslator({ locale, messages: messages(locale), namespace: "publicPreview" });
    const box = (signInHint: boolean) => renderToStaticMarkup(<AppSubscribeBox copy={appSubscribeCopy(t as never, locale, { signInHint })} />);
    const signedIn = box(false);
    expect(signedIn).toContain(t("appSubscribeTitle"));
    expect(signedIn).toContain("App Store");
    expect(signedIn).toMatch(new RegExp(`<a href="/pricing"[^>]*>${t("links.pricing")}</a>`));
    expect(signedIn.match(/href="[^"]*"/g)).toEqual([`href="https://apps.apple.com/app/id6771440905"`, `href="/pricing"`]);
    expect(signedIn).not.toMatch(/<button|<form|checkout|stripe/i);
    expect(signedIn.match(/19[.,]99/g)).toHaveLength(1);
    // The pricing page and the home page do not point at themselves or twice.
    expect(box(true)).not.toContain("/pricing");
  });
});
