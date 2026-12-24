/**
 * OTO-09 (6) — the DKIM check against a message this code did not sign: RFC 8463, Appendix A.3
 * (https://www.rfc-editor.org/rfc/rfc8463#appendix-A), with the public key published there.
 */
import { describe, expect, it } from "vitest";
import { multipartField, relayedMessage, verifyMail } from "../email-origin";

const MESSAGE = [
  "DKIM-Signature: v=1; a=ed25519-sha256; c=relaxed/relaxed;",
  " d=football.example.com; i=@football.example.com;",
  " q=dns/txt; s=brisbane; t=1528637909; h=from : to :",
  " subject : date : message-id : from : subject : date;",
  " bh=2jUSOH9NhtVGCQWNr9BrIAPreKQjO6Sn7XIkfJVOzv8=;",
  " b=/gCrinpcQOoIfuHNQIbq4pgh9kyIK3AQUdt9OdqQehSwhEIug4D11Bus",
  " Fa3bT3FY5OsU7ZbnKELq+eXdp1Q1Dw==",
  "From: Joe SixPack <joe@football.example.com>",
  "To: Suzie Q <suzie@shopping.example.net>",
  "Subject: Is dinner ready?",
  "Date: Fri, 11 Jul 2003 21:00:37 -0700 (PDT)",
  "Message-ID: <20030712040037.46341.5F8J@football.example.com>",
  "",
  "Hi.",
  "",
  "We lost the game.  Are you hungry yet?",
  "",
  "Joe.",
  "",
].join("\r\n");
const RECORD = "v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";
const NOW = Date.parse("2003-07-12T05:00:00Z");

const check = (text: string, over: Partial<Parameters<typeof verifyMail>[0]> = {}) => verifyMail({
  message: Buffer.from(text), mailbox: "suzie@shopping.example.net", now: NOW,
  mayStart: async (s) => s === "joe@football.example.com",
  resolveTxt: async (name) => (name === "brisbane._domainkey.football.example.com" ? [[RECORD]] : []), ...over,
});
const reason = async (r: ReturnType<typeof check>) => { const v = await r; return v.ok ? "ok" : v.reason; };

describe("verifyMail", () => {
  it("accepts the RFC 8463 message, also when a relay turned CRLF into LF", async () => {
    for (const text of [MESSAGE, MESSAGE.replaceAll("\r\n", "\n")]) {
      expect(await check(text)).toMatchObject({ ok: true, mail: { from: "joe@football.example.com", signedBy: "football.example.com", subject: "Is dinner ready?" } });
    }
  });

  it.each([
    ["a changed body", MESSAGE.replace("lost", "won"), {}, "email_signature_invalid"],
    ["an appended body", `${MESSAGE}P.S.\r\n`, {}, "email_signature_invalid"],
    ["a changed subject", MESSAGE.replace("dinner", "lunch"), {}, "email_signature_invalid"],
    ["a second subject", MESSAGE.replace("Subject:", "Subject: Other\r\nSubject:"), {}, "email_malformed"],
    ["an unsigned Cc", MESSAGE.replace("Subject:", "Cc: x@example.net\r\nSubject:"), {}, "email_signature_invalid"],
    ["a partly signed body", MESSAGE.replace("v=1;", "v=1; l=10;"), {}, "email_signature_invalid"],
    ["a revoked key", MESSAGE, { resolveTxt: async () => [["v=DKIM1; k=ed25519; p="]] }, "email_signature_invalid"],
    ["a domain that is only testing", MESSAGE, { resolveTxt: async () => [[`${RECORD}; t=y`]] }, "email_signature_invalid"],
    ["two key records", MESSAGE, { resolveTxt: async () => [[RECORD], [RECORD]] }, "email_signature_invalid"],
    ["another mailbox", MESSAGE, { mailbox: "other@shopping.example.net" }, "email_not_addressed"],
    ["no mailbox", MESSAGE, { mailbox: undefined }, "email_mailbox_not_set"],
    ["a mail older than the window", MESSAGE, { now: NOW + 80 * 3_600_000 }, "email_too_old"],
    ["a mail from the future", MESSAGE, { now: NOW - 3 * 3_600_000 }, "email_too_old"],
    ["an author without consent", MESSAGE, { mayStart: async () => false }, "email_sender_not_allowed"],
  ])("refuses %s", async (_name, text, over, expected) => {
    expect(await reason(check(text, over))).toBe(expected);
  });

  it("answers at once to headers and values made to be slow", async () => {
    const long = 300_000;
    const started = Date.now();
    expect(await reason(check(MESSAGE.replace(/Date: .*/, `Date: a${" ".repeat(long)}b`)))).toBe("email_malformed");
    expect(await reason(check(MESSAGE.replace(/From: .*/, `From: "${'\\"'.repeat(long)}`)))).toBe("email_malformed");
    expect(await reason(check(MESSAGE.replace(/To: .*/, `To: "${'\\"'.repeat(long)}`)))).toBe("email_malformed");
    expect(relayedMessage({ rawEmail: `A${"\n".repeat(long)}!` })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("tells a missing DNS answer from a missing record", async () => {
    const fails = (code: string) => reason(check(MESSAGE, { resolveTxt: async () => { throw Object.assign(new Error(code), { code }); } }));
    expect(await fails("ENOTFOUND")).toBe("email_signature_invalid");
    expect(await fails("ETIMEOUT")).toBe("email_check_unavailable");
  });

  it("reads the message out of the delivery only when it is there exactly once", () => {
    const part = (name: string, text: string) => `--b\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${text}\r\n`;
    const type = "multipart/form-data; boundary=b";
    const field = (...parts: string[]) => multipartField(type, Buffer.from(`${parts.join("")}--b--\r\n`), "email")?.toString();
    expect(field(part("to", "x"), part("email", "A: b\r\n\r\nbody"))).toBe("A: b\r\n\r\nbody");
    expect(field(part("email", "1"), part("email", "2"))).toBeUndefined();
    expect(field(part("subject", "email"))).toBeUndefined();
    expect(multipartField("application/json", Buffer.from(""), "email")).toBeUndefined();
    expect(relayedMessage({ rawEmail: "not base64!" })).toBeUndefined();
    expect(relayedMessage("text")).toBeUndefined();
  });
});
