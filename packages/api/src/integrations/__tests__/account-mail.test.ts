/** Account mail: counted, reported without personal data, through an exchangeable provider. No request leaves. */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
const env = vi.hoisted(() => ({ NODE_ENV: "production", OFFLINE_MODE: false, API_PUBLIC_URL: "https://api.example.test" }));
vi.mock("../../lib/logger", () => ({ logger: log }));
const alarm = vi.hoisted(() => vi.fn());
vi.mock("../../config/env", () => ({ env }));
vi.mock("../../lib/sentry", () => ({ captureException: alarm }));

import { accountMailDown, accountMailNotSaved, accountMailReport, accountMailState, resetAccountMailForTests, sendAccountEmail } from "../account-mail";
import { sendPasswordResetEmail, sendVerifyEmail, sendWelcomeEmail } from "../email-templates";
import { emailProvider, emailProviderName } from "../email-providers";
import { guardedDestinationAllowed } from "../../lib/egress-rules";

const TO = "person@example.test";
const mail = { to: TO, subject: "Hello Synthetic Person", body: "<p>Hi</p>" };
const request = vi.fn();
const logged = () => JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);

beforeEach(() => {
  vi.clearAllMocks();
  resetAccountMailForTests();
  env.NODE_ENV = "production";
  env.OFFLINE_MODE = false;
  vi.stubGlobal("fetch", request);
  vi.stubEnv("SENDGRID_API_KEY", randomUUID());
  vi.stubEnv("EMAIL_PROVIDER", "");
  vi.stubEnv("EMAIL_API_KEY", "");
  request.mockReset().mockImplementation(async () => new Response(null, { status: 202, headers: { "x-message-id": "m1" } }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("counts a mail the provider took", async () => {
  expect(accountMailState()).toBe("none-yet");
  expect(await sendAccountEmail("verify", mail)).toBe(true);
  expect(accountMailReport()).toMatchObject({
    state: "ok", provider: "sendgrid", keySet: true, counts: { verify: { sent: 1, failed: 0 }, reset: { sent: 0, failed: 0 } }, lastReason: null,
  });
});

it("logs and counts a refusal without the address, the subject or the provider's text", async () => {
  request.mockImplementation(async () => new Response(`{"errors":["${TO} is not allowed"]}`, { status: 401 }));
  await expect(sendPasswordResetEmail({ to: TO, resetUrl: "https://app.example.test/r?token=x" })).rejects.toThrow();
  await expect(sendVerifyEmail({ to: TO, verifyUrl: "https://app.example.test/v?token=x" })).rejects.toThrow();
  await sendWelcomeEmail({ to: TO, name: "Synthetic Person", tenantName: "Synthetic Ltd" });
  expect(log.error.mock.calls).toEqual(["reset", "verify", "welcome"].map(kind => [{ kind, reason: "http_401" }, "Account mail was not sent"]));
  expect(logged()).not.toMatch(/person@|Synthetic|not allowed/);
  expect(accountMailReport()).toMatchObject({ state: "failing", lastReason: "http_401", counts: { welcome: { failed: 1 }, verify: { failed: 1 }, reset: { failed: 1 } } });
  expect(JSON.stringify(accountMailReport())).not.toContain("person@");
});

it("is ok again after the next mail that leaves, and keeps the time of the failure", async () => {
  request.mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }));
  await expect(sendAccountEmail("reset", mail)).rejects.toThrow();
  expect(accountMailReport().lastReason).toBe("ENOTFOUND");
  await sendAccountEmail("reset", mail);
  expect(logged()).not.toContain("person@"); // neither a mail that left nor one that did not
  expect(accountMailState()).toBe("ok");
  expect(accountMailReport().lastFailedAt).toEqual(expect.any(String));
});

it("gives a silent provider up and calls it a timeout", async () => {
  request.mockImplementation(async (_url, init) => { expect(init.signal).toBeInstanceOf(AbortSignal); throw new DOMException("late", "TimeoutError"); });
  await expect(sendAccountEmail("verify", mail)).rejects.toThrow();
  expect(accountMailReport().lastReason).toBe("timeout");
});

it("without a key: production fails and names nobody, offline and development only note it", async () => {
  vi.stubEnv("SENDGRID_API_KEY", "");
  await expect(sendAccountEmail("welcome", mail)).rejects.toThrow("EMAIL DISABLED");
  expect(accountMailReport()).toMatchObject({ state: "failing", keySet: false, lastReason: "no_key" });
  resetAccountMailForTests();
  env.OFFLINE_MODE = true;
  expect(await sendAccountEmail("welcome", mail)).toBe(false);
  expect(logged()).not.toMatch(/person@|Synthetic/);
  env.NODE_ENV = "development";
  env.OFFLINE_MODE = false;
  expect(await sendAccountEmail("welcome", mail)).toBe(false);
  expect(accountMailState()).toBe("none-yet");
  expect(request).not.toHaveBeenCalled();
});

it.each([
  ["resend", "https://api.resend.com/emails", "id", (key: string) => ({ Authorization: `Bearer ${key}` }),
    { from: "noreply@braavolabs.com", to: [TO], subject: mail.subject, html: mail.body }],
  ["postmark", "https://api.postmarkapp.com/email", "MessageID", (key: string) => ({ "X-Postmark-Server-Token": key }),
    { From: "noreply@braavolabs.com", To: TO, Subject: mail.subject, HtmlBody: mail.body, TrackOpens: false, TrackLinks: "None" }],
] as const)("EMAIL_PROVIDER=%s uses its own address, key and body", async (name, url, idField, auth, body) => {
  const key = randomUUID();
  vi.stubEnv("EMAIL_PROVIDER", ` ${name.toUpperCase()} `);
  vi.stubEnv("EMAIL_API_KEY", key);
  vi.stubEnv("SENDGRID_FROM_EMAIL", undefined);
  request.mockImplementation(async () => Response.json({ [idField]: "m2" }));
  expect(await sendAccountEmail("verify", mail)).toBe(true);
  expect(request.mock.calls[0][0]).toBe(url);
  expect(request.mock.calls[0][1].headers).toMatchObject(auth(key));
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual(body);
  expect(guardedDestinationAllowed(url, "POST")).toBe(true);
  request.mockImplementation(async () => Response.json({ ErrorCode: 406, Message: "inactive" }));
  await expect(sendAccountEmail("verify", mail)).rejects.toThrow("did not confirm");
  expect(accountMailReport()).toMatchObject({ provider: name, keySet: true, lastReason: "no_confirmation" });
});

it("does not use another provider's key, and an unknown name sends nothing", async () => {
  vi.stubEnv("EMAIL_PROVIDER", "resend");
  await expect(sendAccountEmail("verify", mail)).rejects.toThrow("EMAIL_API_KEY");
  for (const name of ["sendgird", "constructor", "__proto__"]) {
    vi.stubEnv("EMAIL_PROVIDER", name);
    expect(emailProviderName()).toBeUndefined();
    await expect(sendAccountEmail("verify", mail)).rejects.toThrow("not a known mail service");
  }
  expect(accountMailReport()).toMatchObject({ provider: "unknown", keySet: false, lastReason: "unknown_provider" });
  expect(request).not.toHaveBeenCalled();
});

it.each([
  ["sendgrid", { reply_to: { email: "r@example.test" }, headers: { "X-Note": "1" } }],
  ["resend", { reply_to: "r@example.test", headers: { "X-Note": "1" } }],
  ["postmark", { ReplyTo: "r@example.test", Headers: [{ Name: "X-Note", Value: "1" }] }],
] as const)("%s gets the reply address and the extra headers in its own form", (name, part) => {
  const body = emailProvider(name).payload({ from: "f@example.test", to: TO, subject: "s", html: "h", tracking: false, replyTo: "r@example.test", headers: { "X-Note": "1" } });
  expect(JSON.parse(JSON.stringify(body))).toMatchObject(part);
});

describe("the alarm", () => {
  const refuse = (status: number) => request.mockImplementation(async () => new Response(`${TO} refused`, { status }));
  const codes = () => alarm.mock.calls.map(([err]) => err.code);
  afterEach(() => { vi.useRealTimers(); alarm.mockReset(); });

  it("is raised for each of the three mails, in fixed words, as a fault of the server", async () => {
    refuse(401);
    await expect(sendPasswordResetEmail({ to: TO, resetUrl: "https://app.example.test/r?token=secret-link" })).rejects.toThrow();
    await expect(sendVerifyEmail({ to: TO, verifyUrl: "https://app.example.test/v?token=secret-link" })).rejects.toThrow();
    await sendWelcomeEmail({ to: TO, name: "Synthetic Person", tenantName: "Synthetic Ltd" });
    expect(codes()).toEqual(["MAIL_RESET_HTTP_401", "MAIL_VERIFY_HTTP_401", "MAIL_WELCOME_HTTP_401"]);
    for (const [err, context, source] of alarm.mock.calls) {
      expect([err.name, err.message, err.cause, context, source]).toEqual(["AccountMailNotSent", "Account mail was not sent", undefined, { source: "account-mail" }, { server: true }]);
      expect(err.stack).not.toMatch(/person@|Synthetic|secret-link/);
    }
  });

  it("comes once an hour for the same kind and reason, and every mail is still counted and logged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    refuse(401);
    const fail = () => expect(sendAccountEmail("reset", mail)).rejects.toThrow();
    await fail(); await fail();
    refuse(500);
    await fail();
    expect(codes()).toEqual(["MAIL_RESET_HTTP_401", "MAIL_RESET_HTTP_500"]);
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    await fail();
    expect(codes()).toHaveLength(3);
    expect(accountMailReport().counts.reset.failed).toBe(4);
    expect(log.error).toHaveBeenCalledTimes(4);
  });

  it("is raised for a link that could not be stored, and a fault of the alarm itself stops nothing", () => {
    alarm.mockImplementation(() => { throw new Error("alarm away"); });
    accountMailNotSaved("verify");
    expect(codes()).toEqual(["MAIL_VERIFY_NOT_SAVED"]);
    expect(accountMailReport()).toMatchObject({ state: "failing", lastReason: "not_saved", counts: { verify: { failed: 1 } } });
    expect(log.error).toHaveBeenCalledOnce();
  });
});

describe("what everybody may know: can account mail not be sent at the moment?", () => {
  const answer = (status: number) => request.mockImplementation(async () => new Response(null, { status }));
  const send = (kind: Parameters<typeof sendAccountEmail>[0]) => sendAccountEmail(kind, mail).catch(() => undefined);
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const MINUTE = 60_000;
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("one sign-up in a hiccup of the service says nothing, though both of its mails are refused", async () => {
    answer(503);
    await Promise.all([send("welcome"), send("verify")]);
    later(MINUTE - 1);
    await send("verify");
    expect(accountMailDown()).toBe(false);
  });

  it("refusals a minute apart say yes, the next mail that leaves says no", async () => {
    expect(accountMailDown()).toBe(false);
    answer(503);
    await send("welcome");
    later(MINUTE);
    expect(accountMailDown()).toBe(false);
    await send("verify");
    expect(accountMailDown()).toBe(true);
    answer(202);
    await send("verify");
    expect(accountMailDown()).toBe(false);
    answer(503);
    await send("verify");
    expect(accountMailDown()).toBe(false); // counted anew
  });

  it.each(["CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID", "ECONNRESET", "UND_ERR_CONNECT_TIMEOUT"])(
    "a connection that fails with %s speaks of the service", async (code) => {
      request.mockImplementation(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code } }); });
      await send("welcome"); later(MINUTE); await send("verify");
      expect(accountMailReport().lastReason).toBe(code);
      expect(accountMailDown()).toBe(true);
    });

  it("a reset changes nothing, refused or sent: it would tell that the address has an account", async () => {
    answer(401);
    for (let i = 0; i < 5; i++) { await send("reset"); later(MINUTE); }
    expect(accountMailDown()).toBe(false);
    await send("welcome"); later(MINUTE); await send("verify");
    expect(accountMailDown()).toBe(true);
    answer(202);
    await send("reset");
    expect(accountMailDown()).toBe(true);
  });

  it("a refusal about one address or one mail says nothing about the service", async () => {
    answer(400);
    for (let i = 0; i < 3; i++) { await send("verify"); later(MINUTE); }
    accountMailNotSaved("verify"); later(MINUTE); accountMailNotSaved("verify");
    expect(accountMailDown()).toBe(false);
  });

  it("an old refusal is forgotten after an hour", async () => {
    answer(401);
    await send("welcome"); later(MINUTE); await send("verify");
    later(60 * MINUTE - 1);
    expect(accountMailDown()).toBe(true);
    later(1);
    expect(accountMailDown()).toBe(false);
    await send("verify"); // the first of a new row, not the third of the old one
    expect(accountMailDown()).toBe(false);
  });

  it("without a usable setting it is so before the first mail, but not in development or offline", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SENDGRID_API_KEY", "");
    expect(accountMailDown()).toBe(true);
    vi.stubEnv("OFFLINE_MODE", "true");
    expect(accountMailDown()).toBe(false);
    vi.stubEnv("OFFLINE_MODE", "false");
    vi.stubEnv("NODE_ENV", "development");
    expect(accountMailDown()).toBe(false);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SENDGRID_API_KEY", randomUUID());
    vi.stubEnv("EMAIL_PROVIDER", "sendgird");
    expect(accountMailDown()).toBe(true);
  });
});
