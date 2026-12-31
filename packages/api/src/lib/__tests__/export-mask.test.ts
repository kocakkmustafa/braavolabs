/** EKP-10: what looks like a key does not leave in an export, and masking a long text takes no long time. */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MASK } from "../../modules/automation-importer/mask-secrets";
import { containsRawSecret } from "../../modules/run/chat";
import { maskText, maskValue } from "../export-mask";

const hex = (n: number) => randomBytes(n).toString("hex");
// Put together here, so that no line of this file looks like a key.
const line = (edge: string, kind = "") => `${"-".repeat(5)}${edge} ${kind}PRIVATE KEY${"-".repeat(5)}`;
const secrets: Record<string, string> = {
  provider: "sk-" + hex(16), stripe: ["sk", "live", hex(8)].join("_"), restricted: ["rk", "test", hex(8)].join("_"), webhook: "whsec" + "_" + hex(8),
  gitlab: "glpat" + "-" + hex(10), npm: "npm" + "_" + hex(12), github: "ghp" + "_" + hex(12), githubFine: "github" + "_pat_" + hex(12),
  slack: "xoxb" + "-" + hex(8), aws: "AKIA" + hex(8).toUpperCase(), google: "AIza" + hex(20),
  jwt: ["eyJ" + hex(8), hex(12), hex(16)].join("."), bearer: "Bearer " + hex(12),
  login: ["postgres:/", `app:${hex(8)}@db.example.invalid`, "x"].join("/"), named: ["DB_PASSWORD", hex(8)].join("="), json: ['"client_secret"', `"${hex(8)}"`].join(": "),
  pem: [line("BEGIN"), hex(40), hex(40), line("END")].join("\n"), openPem: [line("BEGIN", "EC "), hex(40)].join("\n"),
};
const random = /[0-9a-f]{16,}/i;

describe("maskText", () => {
  it.each(Object.entries(secrets))("takes out %s and leaves the text around it", (_name, secret) => {
    expect(containsRawSecret(secret)).toBe(true);
    const masked = maskText(`Before it.\n${secret}`);
    expect(masked).toMatch(/^Before it\.\n/);
    expect(masked).toContain(MASK);
    expect(masked).not.toMatch(random);
  });

  it("takes out a login without a name, a login in a header, and a name inside JSON inside JSON", () => {
    const value = hex(8);
    const twice = JSON.stringify(JSON.stringify(JSON.stringify({ client_secret: value, note: "kept" })));
    for (const text of [["redis:/", `:${value}@cache.example.invalid`].join("/"), "Authorization: Basic " + value, JSON.stringify({ Authorization: "Basic " + value }),
      JSON.stringify(JSON.stringify({ client_secret: value })), twice]) {
      const masked = maskText(`Before it. ${text} after`);
      expect(masked, text.replace(value, "")).toContain(MASK);
      expect(masked).not.toMatch(random);
      expect(masked).toMatch(/^Before it\. .* after$/);
    }
    expect(maskText(twice)).toContain("kept");
    expect(maskText("The Basic plan and Basic authorization")).toBe("The Basic plan and Basic authorization");
  });

  it("takes out every one of several, also in one long line", () => {
    const all = Object.entries(secrets).filter(([name]) => name !== "openPem").map(([, secret]) => secret).join(" , ");
    expect(maskText(all + " end")).not.toMatch(random);
    expect(maskText(all + " end")).toMatch(/ end$/);
  });

  it("leaves ordinary text as it is", () => {
    for (const text of ["", "The report is ready. See https://example.org/a?b=c and mail@example.org.", "Token budget: 12", "a.b.c", "İş tamamlandı ✓",
      "v1.2.3 of braavolabs-mobile-app-with-a-long-name.example.org"]) expect(maskText(text)).toBe(text);
  });

  it("stays quick on long texts made to be slow", () => {
    const n = 400_000;
    const started = performance.now();
    for (const piece of ["-eyJ", "a.", "a+", "://a", "token ", "_token", line("BEGIN").slice(0, -5), "Bearer ", "\"", "sk-", " \t", "Authorization:", "Authorization: Basic ", "token\\", "token\\\":\\", "\\"]) maskText(piece.repeat(n / piece.length));
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});

describe("maskValue", () => {
  it("masks by name and by content at every depth and keeps counts, dates and empty values", () => {
    const at = new Date();
    expect(maskValue({ text: secrets.github, list: [{ apiKey: "short", tokens: 12, maxTokens: 5, note: "ok" }], password: 1234, secret: null, token: false,
      credentials: { user: "x" }, at, none: undefined })).toEqual({ text: MASK, list: [{ apiKey: MASK, tokens: 12, maxTokens: 5, note: "ok" }], password: MASK, secret: null,
      token: false, credentials: MASK, at, none: undefined });
    expect(JSON.stringify(maskValue({ [secrets.github!]: 1 }))).not.toMatch(random);
  });

  it("ends a value that is nested too deep instead of passing it on", () => {
    let value: unknown = secrets.github;
    for (let i = 0; i < 500; i++) value = i % 2 ? [value] : { a: value };
    expect(JSON.stringify(maskValue(value))).not.toMatch(random);
  });

  it("keeps a name such as __proto__ an ordinary name", () => {
    const masked = maskValue(JSON.parse('{"__proto__":{"admin":true}}')) as object;
    expect(Object.getPrototypeOf(masked)).toBe(Object.prototype);
    expect(JSON.stringify(masked)).toBe('{"__proto__":{"admin":true}}');
  });
});
