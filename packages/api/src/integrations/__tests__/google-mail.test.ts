/** Account mail through Google Workspace. Google, the key and the counter are made up here; no request leaves. */
import { createVerify, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
const env = vi.hoisted(() => ({
  NODE_ENV: "production", OFFLINE_MODE: false, API_PUBLIC_URL: "https://api.example.test",
  JWT_SECRET: globalThis.crypto.randomUUID(),
}));
const redis = vi.hoisted(() => ({ eval: vi.fn(), zrem: vi.fn() }));
vi.mock("../../lib/logger", () => ({ logger: log }));
vi.mock("../../config/env", () => ({ env }));
vi.mock("../../lib/redis", () => ({ redis }));

import { accountMailMayArrive, accountMailReport, resetAccountMailForTests, sendAccountEmail } from "../account-mail";
import { sendEmail, type SendEmailParams } from "../email";
import { accountMailProviderName, contactMailProblem } from "../email-providers";
import { sendWelcomeEmail } from "../email-templates";
import { googleMailCap, googleMailSetup, namesFromAddress, resetGoogleMailForTests } from "../google-mail";
import { guardedDestinationAllowed } from "../../lib/egress-rules";
import { runWithToolCallContext } from "../../lib/tool-call-context";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
const TO = "person@example.test";
const USER = "mailbox@sender.example.test";
const FROM = "noreply@sender.example.test";
const ACCOUNT = "mailer@synthetic-project.iam.gserviceaccount.com";
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const file = (part: object = {}) => Buffer.from(JSON.stringify({
  type: "service_account", client_email: ACCOUNT, private_key_id: "kid-1", private_key: pem, token_uri: "https://elsewhere.example.test/", ...part,
})).toString("base64");

const mail = { to: TO, subject: "Your link", body: "<p>Hi ✓</p>" };
const contact = { kind: "contact" as const, to: TO, subject: "S", body: "B", outbound: { tenantId: "tenant-1" } };
const request = vi.fn();
let access = "";
let places: string[] = [];
let perAddress = new Map<string, string[]>();
let lastAt = new Map<string, number>();
/** What the script in google-mail.ts does, without the end of the 24 hours (google-mail-count.db.test.ts has the real one). */
const count = async (_script: string, _keys: number, _day: string, address: string, _old: number, now: number, limit: number, id: string,
  most: number, atOnce: number, pause: number, repeats: number) => {
  const own = perAddress.get(address) ?? [];
  if (places.length >= (own.length ? repeats : limit)) return [0, places.length];
  if (own.length >= most || (own.length >= atOnce && now - lastAt.get(address)! < pause)) return [-1, places.length];
  places.push(id);
  perAddress.set(address, [...own, id]);
  lastAt.set(address, now);
  return [1, places.length];
};
let answerToken: () => Response | Promise<Response>;
let answerSend: () => Response | Promise<Response>;

const urls = () => request.mock.calls.map(([url]) => String(url));
const reason = (promise: Promise<unknown>) => promise.then(() => "sent", (err: { reason?: string }) => err.reason);
const logged = () => JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);
/** The mail Google was given, as text. */
const sentMime = () => {
  const call = request.mock.calls.filter(([url]) => url === SEND_URL).at(-1)!;
  return Buffer.from(JSON.parse(call[1].body).raw, "base64url").toString("utf8");
};
const decoded = (mime: string) => Buffer.from(mime.split("\r\n\r\n")[1]!, "base64").toString("utf8");

beforeEach(() => {
  vi.clearAllMocks();
  resetAccountMailForTests();
  resetGoogleMailForTests();
  env.NODE_ENV = "production";
  env.OFFLINE_MODE = false;
  access = randomUUID();
  places = [];
  answerToken = () => Response.json({ access_token: access, expires_in: 3599 });
  answerSend = () => Response.json({ id: "g-1" });
  request.mockReset().mockImplementation(async (url: string) => {
    if (url === TOKEN_URL) return answerToken();
    if (url === SEND_URL) return answerSend();
    return new Response(null, { status: 202, headers: { "x-message-id": "sg-1" } });
  });
  perAddress = new Map();
  lastAt = new Map();
  redis.eval.mockReset().mockImplementation(count);
  redis.zrem.mockReset().mockImplementation(async (key: string, id: string) => {
    const list = key === "account-mail:google:day" ? places : perAddress.get(key) ?? [];
    const had = list.includes(id);
    if (had) list.splice(list.indexOf(id), 1);
    return had ? 1 : 0;
  });
  vi.stubGlobal("fetch", request);
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("OFFLINE_MODE", "false");
  // The service of contact mail is ready as well: a failure must not reach it.
  vi.stubEnv("SENDGRID_API_KEY", randomUUID());
  vi.stubEnv("EMAIL_PROVIDER", "");
  vi.stubEnv("ACCOUNT_MAIL_PROVIDER", "google");
  vi.stubEnv("ACCOUNT_MAIL_GOOGLE_KEY", file());
  vi.stubEnv("ACCOUNT_MAIL_GOOGLE_USER", USER);
  vi.stubEnv("ACCOUNT_MAIL_GOOGLE_FROM", FROM);
  vi.stubEnv("ACCOUNT_MAIL_DAILY_CAP", "");
  vi.stubEnv("OUTBOUND_LEGAL_SENDER_ADDRESS", "Test Street 1, Test City");
  vi.stubEnv("OUTBOUND_LEGAL_UNSUBSCRIBE_TEXT", "Opt out: {url}");
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("the way to Google", () => {
  it("sends one account mail with the one permission, and keeps the token for the next", async () => {
    expect(await sendAccountEmail("reset", mail)).toBe(true);
    expect(await sendAccountEmail("verify", mail)).toBe(true);
    expect(urls()).toEqual([TOKEN_URL, SEND_URL, SEND_URL]);

    const form = new URLSearchParams(request.mock.calls[0]![1].body);
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [head, claims, signature] = form.get("assertion")!.split(".");
    const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
    expect(read(head!)).toEqual({ alg: "RS256", typ: "JWT", kid: "kid-1" });
    const said = read(claims!);
    // The address of the key file is not used: the statement goes to Google only.
    expect(said).toMatchObject({ iss: ACCOUNT, sub: USER, scope: "https://www.googleapis.com/auth/gmail.send", aud: TOKEN_URL });
    expect(said.exp - said.iat).toBeLessThanOrEqual(3600);
    expect(createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(pair.publicKey, Buffer.from(signature!, "base64url"))).toBe(true);

    expect(request.mock.calls[1]![1]).toMatchObject({ method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${access}` } });
    const mime = sentMime();
    expect(mime).toContain(`From: Braavolabs <${FROM}>\r\nTo: ${TO}\r\nSubject: Your link\r\n`);
    expect(decoded(mime)).toBe(mail.body);
    expect(accountMailReport()).toMatchObject({
      state: "ok", provider: "google", keySet: true, missing: [], invalid: [], day: { cap: 200, used: 2 },
      counts: { reset: { sent: 1 }, verify: { sent: 1 } },
    });
  });

  it("both addresses are allowed destinations, and nothing else of Gmail", () => {
    expect(guardedDestinationAllowed(TOKEN_URL, "POST")).toBe(true);
    expect(guardedDestinationAllowed(SEND_URL, "POST")).toBe(true);
    expect(guardedDestinationAllowed("https://gmail.googleapis.com/gmail/v1/users/me/messages", "GET")).toBe(false);
  });

  it("no word of a mail becomes a header", async () => {
    await sendAccountEmail("reset", { to: TO, subject: "Hello\r\nBcc: other@example.test X: ığüş", body: "x\r\n\r\nBcc: other@example.test" });
    const head = sentMime().split("\r\n\r\n")[0]!;
    expect(head).not.toMatch(/Bcc|other@/);
    const words = [...head.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map(([, part]) => Buffer.from(part!, "base64").toString()).join("");
    expect(words).toBe("Hello Bcc: other@example.test X: ığüş");
    for (const to of [`${TO}\r\nBcc: other@example.test`, `${TO}, other@example.test`, `Name <${TO}>`, "no-address", ""]) {
      request.mockClear();
      expect(await reason(sendAccountEmail("reset", { ...mail, to }))).toBe("bad_address");
      expect(request).not.toHaveBeenCalled();
    }
    await sendAccountEmail("reset", { ...mail, to: "person@bücher.example.test" });
    expect(sentMime()).toContain("To: person@xn--bcher-kva.example.test\r\n");
  });
});

describe("a refused mail", () => {
  it.each([
    ["the token is refused", () => { answerToken = () => Response.json({ error: "unauthorized_client", error_description: TO }, { status: 401 }); }, "token_http_401", false],
    ["the token is unreadable", () => { answerToken = () => new Response("null"); }, "token_unreadable", false],
    ["the token has a line break", () => { answerToken = () => Response.json({ access_token: `${access}\n`, expires_in: 3599 }); }, "token_unreadable", false],
    ["Google refuses", () => { answerSend = () => Response.json({ error: { message: `${TO} quota` } }, { status: 429 }); }, "http_429", false],
    ["Google redirects", () => { answerSend = () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/" } }); }, "http_302", false],
    ["Google is broken", () => { answerSend = () => new Response(TO, { status: 503 }); }, "http_503", true],
    ["Google gave up waiting", () => { answerSend = () => new Response(null, { status: 408 }); }, "timeout", true],
    ["Google is silent", () => { answerSend = () => { throw new DOMException("late", "TimeoutError"); }; }, "timeout", true],
    ["the line breaks", () => { answerSend = () => { throw Object.assign(new TypeError(`Bearer ${access}`), { cause: { code: "ECONNRESET" } }); }; }, "no_answer", true],
    ["Google confirms nothing", () => { answerSend = () => Response.json({}); }, "no_confirmation", true],
  ])("%s: named with a fixed word, given to nobody else, counted", async (_name, arrange, word, mayArrive) => {
    arrange();
    const err = await sendAccountEmail("reset", mail).then(() => undefined, (e: Error) => e);
    expect(err).toMatchObject({ reason: word });
    expect(accountMailMayArrive(err)).toBe(mayArrive);
    // One attempt, and the other service never sees it although its key is there.
    expect(urls().filter(url => url === SEND_URL).length).toBeLessThanOrEqual(1);
    expect(urls().every(url => url === TOKEN_URL || url === SEND_URL)).toBe(true);
    expect(log.error).toHaveBeenCalledWith({ kind: "reset", reason: word }, "Account mail was not sent");
    // A place of the day is given back only when certainly nothing left.
    expect(places).toHaveLength(mayArrive ? 1 : 0);
    expect(accountMailReport()).toMatchObject({ state: "failing", lastReason: word, counts: { reset: { sent: 0, failed: 1 } } });
    const seen = `${logged()}${JSON.stringify(accountMailReport())}${err?.message}${err?.stack}${JSON.stringify(err)}${String((err as { cause?: unknown }).cause)}`;
    for (const hidden of [TO, mail.subject, access, USER, ACCOUNT, pem.slice(40, 80), "unauthorized_client", "quota"]) expect(seen).not.toContain(hidden);
  });

  it("asks for a new token after a 401", async () => {
    await sendAccountEmail("reset", mail);
    answerSend = () => new Response(null, { status: 401 });
    expect(await reason(sendAccountEmail("reset", mail))).toBe("http_401");
    answerSend = () => Response.json({ id: "g-2" });
    await sendAccountEmail("reset", mail);
    expect(urls().filter(url => url === TOKEN_URL)).toHaveLength(2);
  });
});

describe("the settings", () => {
  it("a missing one is named, never its value, and no other service is used", async () => {
    vi.stubEnv("ACCOUNT_MAIL_GOOGLE_KEY", "");
    vi.stubEnv("ACCOUNT_MAIL_GOOGLE_FROM", " ");
    expect(await reason(sendAccountEmail("verify", mail))).toBe("no_key");
    expect(accountMailReport()).toMatchObject({ keySet: false, missing: ["ACCOUNT_MAIL_GOOGLE_KEY", "ACCOUNT_MAIL_GOOGLE_FROM"], invalid: [] });
    env.OFFLINE_MODE = true;
    expect(await sendAccountEmail("verify", mail)).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(logged()).not.toContain(TO);
  });

  it("an unusable one is refused before any request, without its text", async () => {
    const text = randomUUID();
    for (const [name, value] of [
      ["ACCOUNT_MAIL_GOOGLE_KEY", text],
      ["ACCOUNT_MAIL_GOOGLE_KEY", Buffer.from(`{"${text}`).toString("base64")],
      ["ACCOUNT_MAIL_GOOGLE_KEY", Buffer.from("null").toString("base64")],
      ["ACCOUNT_MAIL_GOOGLE_KEY", file({ type: "authorized_user" })],
      ["ACCOUNT_MAIL_GOOGLE_KEY", file({ client_email: `${text}@example.test` })],
      ["ACCOUNT_MAIL_GOOGLE_USER", `${text} no address`],
      ["ACCOUNT_MAIL_GOOGLE_FROM", `${text}@example.test>\r\nBcc: other@example.test`],
    ] as const) {
      vi.stubEnv("ACCOUNT_MAIL_GOOGLE_KEY", file());
      vi.stubEnv("ACCOUNT_MAIL_GOOGLE_USER", USER);
      vi.stubEnv("ACCOUNT_MAIL_GOOGLE_FROM", FROM);
      vi.stubEnv(name, value);
      expect(googleMailSetup()).toEqual({ missing: [], invalid: [name] });
      expect(await reason(sendAccountEmail("reset", mail))).toBe("bad_settings");
    }
    expect(request).not.toHaveBeenCalled();
    expect(logged() + JSON.stringify(accountMailReport())).not.toContain(text);
  });

  it("a key that cannot sign says nothing about itself", async () => {
    const text = randomUUID();
    vi.stubEnv("ACCOUNT_MAIL_GOOGLE_KEY", file({ private_key: `-----BEGIN PRIVATE KEY-----\n${text}\n-----END PRIVATE KEY-----` }));
    const err = await sendAccountEmail("reset", mail).catch((e: Error) => e) as Error;
    expect(err).toMatchObject({ reason: "token_bad_key" });
    expect(`${logged()}${err.stack}${String(err.cause)}`).not.toContain(text);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("the daily number", () => {
  it("sign-ups leave room for resets, resets leave room for a signed-in person", async () => {
    vi.stubEnv("ACCOUNT_MAIL_DAILY_CAP", "10");
    for (let i = 0; i < 6; i++) await sendAccountEmail("welcome", mail);
    expect(await reason(sendAccountEmail("verify", mail))).toBe("daily_cap");
    await sendAccountEmail("reset", mail);
    // From 70 % on a repeat is refused, and a person who asks for the first time is not.
    expect(await reason(sendAccountEmail("reset", mail))).toBe("daily_cap");
    await sendAccountEmail("reset", { ...mail, to: "second@example.test" });
    expect(await reason(sendAccountEmail("reset", { ...mail, to: "third@example.test" }))).toBe("daily_cap");
    for (const kind of ["connect", "second-step"] as const) await sendAccountEmail(kind, mail);
    request.mockClear();
    expect(await reason(sendAccountEmail("second-step", mail))).toBe("daily_cap");
    expect(request).not.toHaveBeenCalled();
    expect(accountMailReport()).toMatchObject({ lastReason: "daily_cap", day: { cap: 10, used: 10 } });
  });

  it("one address gets two resets at once and the next after four hours, whoever asks and however it is written", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const to of ["Person+1@example.test", TO]) await sendAccountEmail("reset", { ...mail, to });
      request.mockClear();
      const refused = await sendAccountEmail("reset", mail).catch((err: unknown) => err);
      expect(refused).toMatchObject({ reason: "address_cap" });
      expect(accountMailMayArrive(refused)).toBe(false);
      expect(accountMailReport()).toMatchObject({ state: "ok", lastReason: "address_cap", counts: { reset: { sent: 2, failed: 1 } } });
      expect(request).not.toHaveBeenCalled();
      await sendAccountEmail("reset", { ...mail, to: "other@example.test" });
      await sendAccountEmail("verify", mail);
      vi.setSystemTime(Date.now() + 4 * 60 * 60 * 1000);
      await sendAccountEmail("reset", mail);
      expect(await reason(sendAccountEmail("reset", mail))).toBe("address_cap");
      expect(JSON.stringify(redis.eval.mock.calls)).not.toMatch(/person|other@/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a computer code that did not leave gives back both its places, and its counter names nobody", async () => {
    vi.stubEnv("ACCOUNT_MAIL_DAILY_CAP", "10");
    answerSend = () => new Response(null, { status: 403 });
    for (let i = 0; i < 5; i++) expect(await reason(sendAccountEmail("connect", mail))).toBe("http_403");
    answerSend = () => Response.json({ id: "g-1" });
    for (let i = 0; i < 3; i++) await sendAccountEmail("connect", { ...mail, to: `person-${i}@example.test` });
    const refused = await sendAccountEmail("connect", mail).catch((err: unknown) => err);
    expect(refused).toMatchObject({ reason: "daily_cap" });
    expect(accountMailMayArrive(refused)).toBe(false);
    expect(places).toHaveLength(3);
    expect([...perAddress.keys()]).toEqual(["account-mail:google:kind:connect"]);
  });

  it("one address gets ten address checks a day, without a pause", async () => {
    for (let i = 0; i < 10; i++) await sendAccountEmail("verify", mail);
    expect(await reason(sendAccountEmail("verify", mail))).toBe("address_cap");
  });

  it("what the mail speaks of is saved after the place and the token, directly before the mail", async () => {
    const at: string[] = [];
    const beforeSend = vi.fn(async () => { at.push(`saved after ${urls().join()}, ${places.length} counted`); });
    await sendAccountEmail("reset", { ...mail, beforeSend });
    expect(at).toEqual([`saved after ${TOKEN_URL}, 1 counted`]);
    expect(urls()).toEqual([TOKEN_URL, SEND_URL]);
    request.mockClear();
    beforeSend.mockRejectedValueOnce(new Error(TO));
    expect(await reason(sendAccountEmail("reset", { ...mail, beforeSend }))).toBe("not_saved");
    expect(places).toHaveLength(1);
    expect(logged()).not.toContain(TO);
    beforeSend.mockClear();
    await sendAccountEmail("reset", mail);
    expect(await reason(sendAccountEmail("reset", { ...mail, beforeSend }))).toBe("address_cap");
    redis.eval.mockRejectedValue(new Error("Connection is closed."));
    expect(await reason(sendAccountEmail("reset", { ...mail, beforeSend }))).toBe("cap_unknown");
    expect(beforeSend).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
  });

  it("a place that Redis counts too late is given back", async () => {
    vi.useFakeTimers();
    try {
      redis.eval.mockImplementation(async (...asked: Parameters<typeof count>) => {
        await new Promise(resolve => setTimeout(resolve, 60_000));
        return count(...asked);
      });
      const waiting = reason(sendAccountEmail("reset", mail));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await waiting).toBe("cap_unknown");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(redis.zrem).toHaveBeenCalledTimes(2);
      expect(places).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing while the counter cannot be read", async () => {
    redis.eval.mockRejectedValue(new Error("Connection is closed."));
    expect(await reason(sendAccountEmail("reset", mail))).toBe("cap_unknown");
    vi.useFakeTimers();
    try {
      redis.eval.mockReturnValue(new Promise(() => undefined));
      const waiting = reason(sendAccountEmail("reset", mail));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await waiting).toBe("cap_unknown");
    } finally {
      vi.useRealTimers();
    }
    expect(request).not.toHaveBeenCalled();
  });

  it.each([["", 200], ["50", 50], ["1000", 1000], ["1001", 200], ["0", 200], ["-1", 200], ["2.5", 200], ["many", 200]])("reads %j as %i", (value, cap) => {
    vi.stubEnv("ACCOUNT_MAIL_DAILY_CAP", value);
    expect(googleMailCap()).toBe(cap);
  });
});

describe("the split between account mail and contact mail", () => {
  it("contact mail never goes to Google: not by a setting, not when its own service fails", async () => {
    await sendEmail(contact);
    expect(urls()).toEqual(["https://api.sendgrid.com/v3/mail/send"]);
    request.mockClear();
    vi.stubEnv("SENDGRID_API_KEY", "");
    expect(await reason(sendEmail(contact))).toBe("no_key");
    vi.stubEnv("EMAIL_PROVIDER", "google");
    expect(await reason(sendEmail(contact))).toBe("unknown_provider");
    expect(request).not.toHaveBeenCalled();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it("a mail without a known kind is refused", async () => {
    for (const kind of [undefined, null, "", "other", "constructor", "__proto__", ["reset"], { toString: () => "reset" }]) {
      expect(await reason(sendEmail({ ...mail, kind, tracking: false } as unknown as SendEmailParams))).toBe("no_kind");
    }
    // @ts-expect-error a caller without a kind does not compile
    expect(await reason(sendEmail({ ...mail, tracking: false }))).toBe("no_kind");
    expect(request).not.toHaveBeenCalled();
  });

  it("a kind that does not fit its sender is refused", async () => {
    // @ts-expect-error a workspace cannot write account mail
    expect(await reason(sendEmail({ ...contact, kind: "reset", tracking: false }))).toBe("wrong_kind");
    expect(await reason(sendEmail({ ...contact, outbound: { tenantId: "" } }))).toBe("wrong_kind");
    expect(request).not.toHaveBeenCalled();
  });

  it("an agent's tool cannot send account mail", async () => {
    const context = { tenantId: "tenant-1", companyId: "company-1" };
    expect(await reason(runWithToolCallContext(context, () => sendAccountEmail("reset", mail)))).toBe("agent_call");
    expect(request).not.toHaveBeenCalled();
  });

  it("names the provider of each: empty stays as today, an unknown name sends nothing", async () => {
    expect(accountMailProviderName({ ACCOUNT_MAIL_PROVIDER: " Google " } as never)).toBe("google");
    expect(accountMailProviderName({} as never)).toBe("sendgrid");
    expect(accountMailProviderName({ EMAIL_PROVIDER: "resend" } as never)).toBe("resend");
    expect(accountMailProviderName({ EMAIL_PROVIDER: "google" } as never)).toBeUndefined();
    vi.stubEnv("ACCOUNT_MAIL_PROVIDER", "gogle");
    expect(await reason(sendAccountEmail("reset", mail))).toBe("unknown_provider");
    expect(request).not.toHaveBeenCalled();
    vi.stubEnv("ACCOUNT_MAIL_PROVIDER", "");
    await sendAccountEmail("reset", mail);
    expect(urls()).toEqual(["https://api.sendgrid.com/v3/mail/send"]);
    expect(accountMailReport()).not.toHaveProperty("day");
  });

  it("says before a claim that contact mail has no service", () => {
    expect(contactMailProblem()).toBeUndefined();
    vi.stubEnv("SENDGRID_API_KEY", "");
    expect(contactMailProblem()).toBe("no_key");
    vi.stubEnv("EMAIL_PROVIDER", "google");
    expect(contactMailProblem()).toBe("unknown_provider");
    vi.stubEnv("OFFLINE_MODE", "true");
    expect(contactMailProblem()).toBeUndefined();
  });
});

describe("words a stranger typed", () => {
  it("are not in the welcome mail", async () => {
    await sendWelcomeEmail({ to: TO, name: "Blocked call now", tenantName: "Write to 0151'234'567" });
    const mime = sentMime();
    const subject = [...mime.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map(([, part]) => Buffer.from(part!, "base64").toString()).join("");
    expect(subject).toContain("person");
    expect(mime.split("\r\n").every(line => line.length <= 76)).toBe(true);
    expect(subject + decoded(mime)).not.toMatch(/Blocked|call now|Write to|0151/);
  });

  it.each([
    ["ayse.k@example.test", "ayse"], ["person+call0151@example.test", "person"], ["0151@example.test", "Braavolabs"],
    [`${"x".repeat(60)}@example.test`, "x".repeat(20)],
  ])("%s is greeted as %s", (to, firstName) => { expect(namesFromAddress(to)).toEqual({ firstName, tenantName: "Braavolabs" }); });
});
