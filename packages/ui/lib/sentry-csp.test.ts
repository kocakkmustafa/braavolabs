import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseSentryIngestOrigin, resolveSentryRelease, sentryConnectSources } from "./sentry-csp";

const uiRoot = path.join(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(uiRoot, file), "utf8");

describe("parseSentryIngestOrigin", () => {
  it("extracts the https origin from a DSN", () => {
    expect(parseSentryIngestOrigin("https://abc123@o42.ingest.de.sentry.io/4500000")).toBe(
      "https://o42.ingest.de.sentry.io",
    );
  });

  it("keeps a non-default port and drops credentials and path", () => {
    expect(parseSentryIngestOrigin("https://key:secret@sentry.example.com:8443/7")).toBe(
      "https://sentry.example.com:8443",
    );
  });

  it("returns null for missing, blank or malformed values", () => {
    for (const value of [undefined, null, "", "   ", "not a url", "abc123@host/1", "https://"]) {
      expect(parseSentryIngestOrigin(value)).toBeNull();
    }
  });

  it("rejects non-https schemes and wildcard hosts", () => {
    expect(parseSentryIngestOrigin("http://key@sentry.example.com/1")).toBeNull();
    expect(parseSentryIngestOrigin("wss://key@sentry.example.com/1")).toBeNull();
    expect(parseSentryIngestOrigin("https://key@*.sentry.io/1")).toBeNull();
  });

  it("rejects hosts that could break out of the CSP source list", () => {
    expect(parseSentryIngestOrigin("https://key@h.io;sandbox/1")).toBeNull();
    expect(parseSentryIngestOrigin("https://key@h.io,evil.example/1")).toBeNull();
    expect(parseSentryIngestOrigin('https://key@h.io"x/1')).toBeNull();
  });
});

describe("sentryConnectSources", () => {
  it("is empty without a usable DSN and one origin with it", () => {
    expect(sentryConnectSources(undefined)).toEqual([]);
    expect(sentryConnectSources("garbage")).toEqual([]);
    expect(sentryConnectSources("https://k@o1.ingest.sentry.io/2")).toEqual(["https://o1.ingest.sentry.io"]);
  });
});

describe("resolveSentryRelease", () => {
  const sha = "ca36025e1f2d3c4b5a69788796a5b4c3d2e1f0a9";

  it("uses the baked commit when SENTRY_RELEASE is unset or empty", () => {
    expect(resolveSentryRelease(undefined, sha)).toBe(sha);
    expect(resolveSentryRelease("", sha)).toBe(sha);
    expect(resolveSentryRelease("  ", sha)).toBe(sha);
  });

  it("prefers an explicit SENTRY_RELEASE", () => {
    expect(resolveSentryRelease("custom-1", sha)).toBe("custom-1");
  });

  it("is undefined when nothing is available", () => {
    expect(resolveSentryRelease("", "")).toBeUndefined();
    expect(resolveSentryRelease(undefined, undefined)).toBeUndefined();
  });
});

describe("CSP and release wiring", () => {
  it("adds the Sentry origin to every connect-src builder in middleware", () => {
    const middleware = read("middleware.ts");
    expect(middleware).toMatch(/sentryConnectSources\(process\.env\.NEXT_PUBLIC_SENTRY_DSN\)/);
    // Static policies are wrapped once; the self-hosted builders add it themselves.
    expect(middleware).toMatch(/PUBLIC_CSP_SERVED = withSentryConnect\(publicCsp\(null\)\)/);
    expect(middleware).toMatch(/return withSentryConnect\(authenticatedCsp\(nonce\)\)/);
    expect(middleware).toMatch(/const connectSources = \[[^\]]*\.\.\.SENTRY_CONNECT\]/);
    expect(middleware).toMatch(/"https:\/\/plausible\.io", \.\.\.SENTRY_CONNECT\]/);
    // No response may still use a bare static policy.
    expect(middleware).not.toMatch(/"Content-Security-Policy": publicCsp\(/);
    expect(middleware).not.toMatch(/: publicCsp\(|\? publicCsp\(|: authenticatedCsp\(/);
    expect(middleware).not.toMatch(/script-src[^\n]*sentry/i);
  });

  it("keeps HTML CSP out of next.config (middleware is the single source)", () => {
    const config = read("next.config.ts");
    const cspKeys = config.match(/key: "Content-Security-Policy"/g) ?? [];
    expect(cspKeys).toHaveLength(1);
    expect(config).toMatch(/source: "\/_next\/static\/:path\*"[\s\S]{0,120}Content-Security-Policy/);
  });

  it("falls back to the baked commit for every Sentry release", () => {
    for (const file of ["sentry.server.config.ts", "sentry.edge.config.ts"]) {
      expect(read(file)).toMatch(/resolveSentryRelease\(process\.env\.SENTRY_RELEASE, process\.env\.NEXT_PUBLIC_SENTRY_RELEASE\)/);
    }
  });
});
