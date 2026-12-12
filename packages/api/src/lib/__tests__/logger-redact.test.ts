import { describe, it, expect } from "vitest";
import { Writable } from "node:stream";
import pino from "pino";
import { logOptions, maskEmails } from "../logger";

const EMAIL_SHAPE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/;

function capture() {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _e, cb) { lines.push(chunk.toString()); cb(); } });
  const log = pino({ ...logOptions, level: "debug" }, stream);
  return { log, lines };
}

describe("logger redaction (YENI-20)", () => {
  it("masks a nested email field", () => {
    const { log, lines } = capture();
    log.info({ user: { id: "u1", email: "someone@example.invalid" }, a: { b: { email: "x@example.invalid" } } }, "hello");
    expect(lines.join("")).not.toMatch(EMAIL_SHAPE);
    const o = JSON.parse(lines[0]);
    expect(o.user.email).toBe("[redacted]");
    expect(o.user.id).toBe("u1");
  });

  it("masks credentials and authorization", () => {
    const { log, lines } = capture();
    log.warn({ password: "p", token: "t", refreshToken: "r", authorization: "Bearer abc", req: { headers: { authorization: "Bearer z" } } }, "x");
    const o = JSON.parse(lines[0]);
    expect([o.password, o.token, o.refreshToken, o.authorization, o.req.headers.authorization]).toEqual(Array(5).fill("[redacted]"));
  });

  it("masks email shaped strings in the message and in arbitrary string values", () => {
    const { log, lines } = capture();
    log.info({ note: "contact a.b+c@mail.example.invalid now", list: ["q@example.invalid"] }, "erased someone@example.invalid ok");
    expect(lines.join("")).not.toMatch(EMAIL_SHAPE);
    expect(JSON.parse(lines[0]).msg).toBe("erased [email] ok");
  });

  it("keeps the existing error reduction working", () => {
    const { log, lines } = capture();
    log.error({ err: new Error("boom") }, "failed");
    const o = JSON.parse(lines[0]);
    expect(o.msg).toBe("failed");
    expect(o.err).toBeDefined();
  });

  it("maskEmails leaves non-email text alone", () => {
    expect(maskEmails("no at sign, user@host")).toBe("no at sign, user@host");
    expect(maskEmails("a@b.co")).toBe("[email]");
  });
});
