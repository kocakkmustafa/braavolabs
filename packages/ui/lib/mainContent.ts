/** Sayfanın kendisi `id="main-content"` taşıyan yollar: kabuk (AuthLayout) aynı kimliği ikinci kez vermez (tek hedef). */
export const OWN_MAIN_CONTENT_PATHS = ["/terms", "/privacy", "/privacy/integrations", "/kvkk", "/cookies", "/gdpr", "/features", "/pricing", "/security", "/docs", "/status", "/support", "/about", "/blog", "/changelog", "/compare", "/contact", "/cost-calculator", "/legal/account-deletion", "/"];
/** Paths whose page draws a `<main>` of its own inside the shell: the shell is a plain box there. */
export const PAGE_MAIN_PATHS = ["/start", "/bench"];
export const ownsMain = (path: string) => OWN_MAIN_CONTENT_PATHS.includes(path) || path.startsWith("/docs/") || path.startsWith("/blog/");
