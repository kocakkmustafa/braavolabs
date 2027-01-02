/**
 * Who can send a mail, read from the source. A new caller stops here on purpose: decide first whether its mail is
 * account mail (written by us, to the holder of an account) or contact mail, then add it to the list below.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const packages = fileURLToPath(new URL("../../../../", import.meta.url));
const roots = readdirSync(packages, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name !== "ui").map(entry => join(packages, entry.name));

function sources(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (["node_modules", "dist", "__tests__", "coverage"].includes(entry.name)) return [];
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.[cm]?[jt]sx?$/.test(entry.name) && !/\.(test|d)\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

/** Without comments, so that a sentence about a function is not a caller. */
const files = roots.flatMap(sources).map(path => ({
  path: relative(packages, path),
  text: readFileSync(path, "utf8").replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, ""),
}));

/** Every mention counts, also an import, another name for it or a call in brackets. */
const mentions = (word: RegExp) => Object.fromEntries(files
  .map(({ path, text }) => [path, text.match(word)?.length ?? 0] as const)
  .filter(([, count]) => count > 0).sort(([a], [b]) => (a < b ? -1 : 1)));

it("reads the sources", () => {
  expect(files.length).toBeGreaterThan(200);
});

it("sendEmail is called by the account mails, the draft, the sequence and the batch, and by nobody else", () => {
  expect(mentions(/\bsendEmail\b/g)).toEqual({
    "api/src/integrations/account-mail.ts": 2,
    "api/src/integrations/email.ts": 2,
    "api/src/modules/draft/router.ts": 2,
    "api/src/modules/outreach/sequence-runner.ts": 2,
  });
  expect(mentions(/\bsendBatchEmails\b/g)).toEqual({ "api/src/integrations/email.ts": 1 });
});

it("account mail is written in the templates only", () => {
  expect(mentions(/\bsendAccountEmail\b/g)).toEqual({ "api/src/integrations/account-mail.ts": 1, "api/src/integrations/email-templates.ts": 6 });
  expect(mentions(/\bsend(Welcome|PasswordReset|Verify|ConnectionCode|SecondStep)Email\b/g)).toEqual({
    "api/src/integrations/email-templates.ts": 5,
    "api/src/modules/auth/auth.service.ts": 7,
    "api/src/modules/auth/second-step.ts": 2,
    "api/src/modules/run/enrollment-code.ts": 2,
  });
  // The functions that write them, one step further out: a route or a tool that asks for one of these sends account mail.
  expect(mentions(/\b(requestPasswordReset|resendVerifyEmail)\b/g)).toEqual({ "api/src/modules/auth/auth.router.ts": 4, "api/src/modules/auth/auth.service.ts": 2 });
  expect(mentions(/\bsendEnrollmentCode\b/g)).toEqual({ "api/src/modules/run/enrollment-code.ts": 1, "api/src/modules/run/executor.router.ts": 2 });
});

it("the files of the mails are loaded by known files only, whole or in parts", () => {
  const loads = (name: string) => Object.keys(mentions(new RegExp(`["'\`]\\.[^"'\`\\n]*/${name}(\\.js)?["'\`]`, "g")));
  expect(loads("google-mail")).toEqual(["account-mail", "email-templates", "email"].map(name => `api/src/integrations/${name}.ts`));
  expect(loads("email-templates")).toEqual(["api/src/modules/auth/auth.service.ts", "api/src/modules/auth/second-step.ts", "api/src/modules/run/enrollment-code.ts"]);
  expect(loads("account-mail")).toEqual(["api/src/index.ts", "api/src/integrations/email-templates.ts", "api/src/modules/auth/auth.router.ts", "api/src/modules/auth/auth.service.ts", "api/src/modules/ops/router.ts", "api/src/modules/run/enrollment-code.ts", "api/src/modules/user/user.router.ts"]);
  expect(loads("auth\\.service")).toEqual(["auth/auth.router", "auth/second-step", "auth/sign-out-everywhere", "sso/sso.router", "user/account-closure"].map(name => `api/src/modules/${name}.ts`));
  expect(loads("enrollment-code")).toEqual(["api/src/modules/run/executor-dispatch.ts", "api/src/modules/run/executor.router.ts"]);
  expect(loads("email-providers")).toEqual([
    ...["account-mail", "email-templates", "email", "google-mail"].map(name => `api/src/integrations/${name}.ts`),
    "api/src/modules/draft/router.ts", "api/src/modules/outreach/sequence-runner.ts",
  ]);
  expect(loads("email")).toEqual(["api/src/integrations/account-mail.ts", "api/src/modules/draft/router.ts", "api/src/modules/outreach/sequence-runner.ts"]);
});

it("only sendEmail reaches Google, and only one file knows its address and settings", () => {
  expect(mentions(/\bsendThroughGoogle\b/g)).toEqual({ "api/src/integrations/email.ts": 2, "api/src/integrations/google-mail.ts": 1 });
  expect(Object.keys(mentions(/gmail\.googleapis\.com|gmail\.send/g))).toEqual(["api/src/integrations/google-mail.ts", "api/src/lib/egress-rules.ts"]);
  expect(Object.keys(mentions(/ACCOUNT_MAIL_GOOGLE_/g))).toEqual(["api/src/config/env.ts", "api/src/integrations/google-mail.ts"]);
});
