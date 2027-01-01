import type { Page } from "@playwright/test";

/**
 * Headless Chromium and Firefox run without scrollbars; desktop WebKit keeps the app's 4px one, which takes layout
 * width, so a 768px window is 764px wide for the page. The specs that measure exact widths hide it in that engine, so
 * every engine is asked the same question. Nothing changes in the other projects.
 */
export async function asWideAsTheWindow(page: Page, browserName: string, isMobile: boolean): Promise<void> {
  if (browserName !== "webkit" || isMobile) return;
  await page.addInitScript(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync("::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }");
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });
}
