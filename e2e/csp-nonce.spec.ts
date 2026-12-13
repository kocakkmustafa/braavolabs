import { test, expect } from "@playwright/test";
import { UI, UI_LAB } from "./ports";

// BRA-018: the lab UI instance runs with CSP_NONCE_MODE on (read per request); the
// default instance keeps today's policy. Same build, no extra server.
const HEADERS = { "X-Forwarded-Proto": "https" };

test.describe("CSP nonce mode", () => {
  test("flag on: nonce policy, no CSP violations, inline theme script runs", async ({ browser }) => {
    const context = await browser.newContext({ extraHTTPHeaders: HEADERS });
    const page = await context.newPage();
    const violations: string[] = [];
    page.on("console", (message) => {
      if (/content security policy|refused to (execute|load)/i.test(message.text())) violations.push(message.text());
    });
    const response = await page.goto(`${UI_LAB}/`, { waitUntil: "networkidle" });
    const policy = response?.headers()["content-security-policy"] ?? "";
    const script = policy.split("; ").find((directive) => directive.startsWith("script-src ")) ?? "";
    expect(script).toMatch(/'nonce-[A-Za-z0-9+/=]{22,}'/);
    expect(script).toContain("'strict-dynamic'");
    expect(script).not.toContain("'unsafe-inline'");
    // The theme-init inline script carries the same nonce and executed.
    const nonce = /'nonce-([^']+)'/.exec(script)?.[1];
    await expect(page.locator("script#braavo-theme-init")).toHaveAttribute("nonce", nonce ?? "");
    await expect(page.locator("html")).toHaveAttribute("data-theme", /.+/);
    expect(violations).toEqual([]);
    await context.close();
  });

  test("flag off: today's policy still serves 'unsafe-inline' and no nonce", async ({ request }) => {
    const response = await request.get(`${UI}/`, { headers: HEADERS });
    const policy = response.headers()["content-security-policy"] ?? "";
    expect(policy).toContain("script-src 'self' 'unsafe-inline'");
    expect(policy).not.toContain("nonce-");
  });
});
