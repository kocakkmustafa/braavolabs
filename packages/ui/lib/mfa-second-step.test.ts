import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * BRA-182: when the server answers "second factor required", sign-in and the OAuth callback must show the challenge
 * and must NOT open a session. The UI test environment has no DOM, so this guards the source order of the decision:
 * the challenge branch has to come (and return) before the call that stores the session.
 */
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const idx = (src: string, needle: string, from = 0) => {
  const i = src.indexOf(needle, from);
  expect(i, `missing: ${needle}`).toBeGreaterThanOrEqual(0);
  return i;
};

describe("login second step", () => {
  const src = read("../app/login/page.tsx");

  it("hands a mfaRequired reply to the challenge and returns before any session is stored", () => {
    const login = idx(src, 'mode === "login"', idx(src, "async function handleSubmit"));
    const challenge = idx(src, '"mfaRequired" in res', login);
    const keep = idx(src, "setMfaToken(res.mfaToken)", challenge);
    const ret = idx(src, "return;", keep);
    const session = idx(src, "setAuth(res.token", login);
    expect(src.slice(keep, ret)).not.toContain("setAuth");
    expect(ret).toBeLessThan(session);
  });

  it("renders the challenge while a challenge token is held, and only a verified result opens the session", () => {
    expect(src).toMatch(/mfaToken \? \(\s*<MfaChallenge mfaToken=\{mfaToken\} onVerified=\{finishMfa\}/);
    const finish = idx(src, "function finishMfa(");
    expect(src.slice(finish, finish + 300)).toContain("setAuth(res.token");
  });
});

describe("OAuth callback second step", () => {
  const src = read("../app/auth/callback/page.tsx");

  it("shows the challenge and returns before any session is stored", () => {
    const exchange = idx(src, "await exchangePromise.current");
    const challenge = idx(src, "isMfaChallenge(bundle)", exchange);
    const keep = idx(src, "setMfaToken(bundle.mfaToken); return;", challenge);
    const session = idx(src, "setAuth(bundle.token", exchange);
    expect(keep).toBeLessThan(session);
  });

  it("renders the challenge while a challenge token is held, and only a verified result opens the session", () => {
    expect(src).toMatch(/if \(mfaToken\) \{[\s\S]*<MfaChallenge mfaToken=\{mfaToken\} onVerified=\{finishMfa\}/);
    const finish = idx(src, "finishMfa");
    expect(src.slice(finish, finish + 400)).toContain("setAuth(res.token");
  });
});
