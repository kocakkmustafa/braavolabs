import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SENTRY_DSN = "https://abc123@o42.ingest.de.sentry.io/4500000";
const SENTRY_ORIGIN = "https://o42.ingest.de.sentry.io";

// Flag-off policies, pinned verbatim: behaviour without CSP_NONCE_MODE must not move.
const PUBLIC_OFF =
  "default-src 'self'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com https://plausible.io; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self' https://api.braavolabs.com https://cloudflareinsights.com https://plausible.io; frame-ancestors 'none'; base-uri 'self'; form-action 'self' https://app.braavolabs.com";
const AUTHENTICATED_OFF =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: https://lh3.googleusercontent.com https://avatars.githubusercontent.com blob:; media-src 'self' blob:; connect-src 'self' https://api.braavolabs.com wss://api.braavolabs.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const SELF_PUBLIC_OFF =
  "default-src 'self'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com https://plausible.io; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self' https://api.example.com https://cloudflareinsights.com https://plausible.io; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const SELF_AUTH_OFF =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: https://lh3.googleusercontent.com https://avatars.githubusercontent.com blob:; media-src 'self' blob:; connect-src 'self' https://api.example.com wss://api.example.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

type Env = Record<string, string | undefined>;

async function run(host: string, env: Env = {}, extraHeaders: Record<string, string> = {}, path = "/") {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) vi.stubEnv(key, "");
    else vi.stubEnv(key, value);
  }
  const { middleware } = await import("../middleware");
  const request = new NextRequest(`https://${host}${path}`, { headers: { host, ...extraHeaders } });
  return middleware(request);
}

function csp(response: Response): string {
  const value = response.headers.get("content-security-policy");
  expect(value).not.toBeNull();
  return value as string;
}

const selfHostedEnv = {
  SELF_HOSTED_SURFACE_HOSTS: "braavo.example.com",
  NEXT_PUBLIC_API_URL: "https://api.example.com",
};
const selfHeaders = { "x-forwarded-proto": "https" };

beforeEach(() => {
  vi.stubEnv("CSP_NONCE_MODE", "");
  vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("middleware CSP with CSP_NONCE_MODE unset (behaviour pinned)", () => {
  it("serves the public policy verbatim", async () => {
    expect(csp(await run("www.braavolabs.com"))).toBe(PUBLIC_OFF);
  });
  it("serves the authenticated policy verbatim", async () => {
    expect(csp(await run("app.braavolabs.com", {}, {}, "/settings"))).toBe(AUTHENTICATED_OFF);
  });
  it("serves the self-hosted policies verbatim", async () => {
    expect(csp(await run("braavo.example.com", selfHostedEnv, selfHeaders))).toBe(SELF_PUBLIC_OFF);
  });
  it("keeps the Sentry connect-src origin", async () => {
    const policy = csp(await run("www.braavolabs.com", { NEXT_PUBLIC_SENTRY_DSN: SENTRY_DSN }));
    expect(policy).toContain(`https://plausible.io ${SENTRY_ORIGIN}; frame-ancestors`);
  });
  it("does not emit x-nonce or nonce tokens", async () => {
    const response = await run("www.braavolabs.com");
    expect(csp(response)).not.toContain("nonce-");
    expect(response.headers.get("x-middleware-request-x-nonce")).toBeNull();
  });
  it.each(["", "0", "false", "off", "garbage"])("treats %j as off", async (value) => {
    expect(csp(await run("www.braavolabs.com", { CSP_NONCE_MODE: value }))).toBe(PUBLIC_OFF);
  });
  it("sends a single CSP header", async () => {
    const response = await run("www.braavolabs.com");
    expect([...response.headers.entries()].filter(([k]) => k.toLowerCase() === "content-security-policy")).toHaveLength(1);
  });
});

const scriptSrc = (policy: string) => policy.split("; ").find((d) => d.startsWith("script-src ")) as string;
const nonceOf = (policy: string) => /'nonce-([A-Za-z0-9+/=]+)'/.exec(policy)?.[1] as string;

describe("middleware CSP with CSP_NONCE_MODE=true", () => {
  const on = { CSP_NONCE_MODE: "true" };

  it.each([
    ["public", "www.braavolabs.com", {}, {}],
    ["authenticated", "app.braavolabs.com", {}, {}, "/settings"],
    ["self-hosted authenticated", "braavo.example.com", selfHostedEnv, selfHeaders, "/settings"],
    ["self-hosted public", "braavo.example.com", selfHostedEnv, selfHeaders],
  ])("%s: nonce + strict-dynamic, no unsafe-inline in script-src", async (_n, host, env, headers, path = "/") => {
    const policy = csp(await run(host, { ...env, ...on }, headers, path));
    const script = scriptSrc(policy);
    expect(script).toContain("'strict-dynamic'");
    expect(script).toMatch(/'nonce-[A-Za-z0-9+/=]{22,}'/);
    expect(script).not.toContain("'unsafe-inline'");
    // style-src is out of scope for this change.
    expect(policy).toContain("style-src 'self' 'unsafe-inline'");
  });

  it("keeps the external script hosts on public surfaces", async () => {
    const script = scriptSrc(csp(await run("www.braavolabs.com", on)));
    expect(script).toContain("https://static.cloudflareinsights.com");
    expect(script).toContain("https://plausible.io");
  });

  it("nonce has at least 128 bits and differs on every request", async () => {
    const nonces = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const nonce = nonceOf(csp(await run("www.braavolabs.com", on)));
      expect(Buffer.from(nonce, "base64").length).toBeGreaterThanOrEqual(16);
      nonces.add(nonce);
    }
    expect(nonces.size).toBe(5);
  });

  it("passes the nonce to the app via x-nonce and the request CSP header", async () => {
    const response = await run("www.braavolabs.com", on);
    const nonce = nonceOf(csp(response));
    expect(response.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
    expect(response.headers.get("x-middleware-request-content-security-policy")).toBe(csp(response));
  });

  it("keeps the Sentry connect-src origin", async () => {
    for (const [host, env, headers, path] of [
      ["www.braavolabs.com", {}, {}, "/"],
      ["app.braavolabs.com", {}, {}, "/settings"],
      ["braavo.example.com", selfHostedEnv, selfHeaders, "/"],
      ["braavo.example.com", selfHostedEnv, selfHeaders, "/settings"],
    ] as const) {
      const policy = csp(await run(host, { ...env, ...on, NEXT_PUBLIC_SENTRY_DSN: SENTRY_DSN }, headers, path));
      expect(policy).toContain(SENTRY_ORIGIN);
    }
  });

  it("changes only script-src relative to the flag-off policy", async () => {
    const strip = (p: string) => p.split("; ").filter((d) => !d.startsWith("script-src ")).join("; ");
    expect(strip(csp(await run("app.braavolabs.com", on, {}, "/settings")))).toBe(strip(AUTHENTICATED_OFF));
    expect(strip(csp(await run("braavo.example.com", { ...selfHostedEnv, ...on }, selfHeaders)))).toBe(strip(SELF_PUBLIC_OFF));
  });

  it("sends a single CSP header", async () => {
    const response = await run("app.braavolabs.com", on, {}, "/settings");
    expect([...response.headers.entries()].filter(([k]) => k.toLowerCase() === "content-security-policy")).toHaveLength(1);
  });
});

// Kept so the self-hosted authenticated constant is exercised in the pinned set.
describe("self-hosted authenticated flag-off policy", () => {
  it("is pinned verbatim", async () => {
    expect(csp(await run("braavo.example.com", selfHostedEnv, selfHeaders, "/settings"))).toBe(SELF_AUTH_OFF);
  });
});
