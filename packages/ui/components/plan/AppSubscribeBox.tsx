import { PLAN_PRICING } from "@ai-company-os/core";
import { bidiIsolate, formatCurrency } from "../../i18n/locales";

/**
 * The one place the web says how to subscribe (BRA-006): Braavolabs
 * subscriptions are sold only in the iOS app, through the App Store. Used by
 * the public /pricing and home pages and by the signed-in /billing and
 * /settings pages, so the price and the wording cannot drift between them.
 * The figure comes from PLAN_PRICING; the web shows the Individual price only
 * here, in the SEO/JSON-LD line and in the legal terms (US price: the app shows the local price
 * before the purchase).
 */
export const IOS_APP_URL = "https://apps.apple.com/app/id6771440905";

export interface AppSubscribeCopy {
  title: string;
  body: string;
  cta: string;
  /** "Already subscribed? Sign in…" — only for signed-out visitors. */
  signedIn?: string;
  /** Label of the link to the pricing page, where there is no sign-in hint: /billing, /settings and the cost calculator. */
  pricing?: string;
}

type Translate = (key: string, values?: Record<string, string>) => string;

/** Builds the box copy from a `publicPreview` translator (server or client). */
export function appSubscribeCopy(t: Translate, locale: string, options: { signInHint: boolean }): AppSubscribeCopy {
  const price = bidiIsolate(
    formatCurrency(PLAN_PRICING.INDIVIDUAL.monthlyUsd, "USD", locale, { minimumFractionDigits: 0, maximumFractionDigits: 2 }),
    locale,
  );
  return {
    title: t("appSubscribeTitle"),
    body: t("appSubscribeBody", { price: t("individualPeriod", { price }) }),
    cta: t("appSubscribeCta"),
    ...(options.signInHint ? { signedIn: t("appSubscribeSignedIn") } : { pricing: t("links.pricing") }),
  };
}

export default function AppSubscribeBox({ copy, className = "" }: { copy: AppSubscribeCopy; className?: string }) {
  return (
    <section className={`bv-glass p-8 flex flex-col items-center text-center ${className}`.trim()} aria-labelledby="app-subscribe-title" data-testid="app-subscribe-box">
      <h2 id="app-subscribe-title" className="font-headline font-semibold text-3xl">{copy.title}</h2>
      <p className="text-on-surface-variant mt-4 leading-relaxed max-w-[62ch]">{copy.body}</p>
      <a href={IOS_APP_URL} rel="noopener" className="bv-btn bv-btn-primary no-underline mt-7" data-testid="app-subscribe-cta">{copy.cta}</a>
      {copy.signedIn ? <p className="text-on-surface-variant text-sm mt-4">{copy.signedIn}</p> : null}
      {copy.pricing ? <a href="/pricing" className="text-on-surface-variant text-sm underline mt-4" data-testid="app-subscribe-pricing">{copy.pricing}</a> : null}
    </section>
  );
}
