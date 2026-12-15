/**
 * Menu entries hidden until the legal texts (DNC, DPA, EULA) are approved; pages are kept.
 * Hidden by default: showing them again requires a code change (no flag, no env variable).
 * Covers voice agent, outreach and A/B tests.
 */
export const LEGAL_GATED_NAV_HREFS: readonly string[] = ["/ab-tests", "/voice-agent", "/outreach"];

export function isLegalGatedNavHref(href: string): boolean {
  return LEGAL_GATED_NAV_HREFS.some((h) => href === h || href.startsWith(`${h}/`));
}
