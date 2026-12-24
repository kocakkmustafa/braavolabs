// Section ids of the static legal pages, in the order of `static.legal.<page>.sections`.
// They do not depend on the language: an id made from a translated title is empty in
// scripts without Latin letters, and a link to a section must work in every language.
export const LEGAL_SECTION_IDS = {
  privacy: [
    "data-we-collect",
    "how-we-use-your-data",
    "data-storage",
    "third-party-services",
    "your-rights",
    "security",
    "changes",
    "contact",
  ],
  terms: [
    "1-acceptance",
    "2-service-description",
    "3-acceptable-use",
    "4-subscriptions",
    "5-paid-plans",
    "6-data-ownership",
    "7-ai-outputs",
    "8-limitation-of-liability",
    "9-termination",
    "10-ios-app-and-apple",
    "11-contact",
  ],
  cookies: [
    "what-cookies-are",
    "cookies-we-use",
    "third-party-cookies",
    "how-to-manage-cookies",
    "legal-basis",
    "contact",
  ],
  integrations: [
    "scope",
    "chrome-extension",
    "github-app",
    "slack-app",
    "cli-and-triggers",
    "outbound-email-and-opting-out",
    "ai-voice-calls",
    "service-providers-and-transfers",
    "retention",
    "your-rights-kvkk-and-gdpr",
    "changes",
    "contact",
  ],
} as const;

export function legalSectionId(page: keyof typeof LEGAL_SECTION_IDS, index: number): string {
  return LEGAL_SECTION_IDS[page][index] ?? `section-${index + 1}`;
}
