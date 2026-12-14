import { describe, it, expect } from "vitest";
import { Writable } from "node:stream";
import pino from "pino";
import http from "node:http";
import { z } from "zod";
import { errorForLog } from "../error-log";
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

  it("leaves class instances alone: a real ServerResponse keeps statusCode via pino's res serializer", () => {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _e, cb) { lines.push(chunk.toString()); cb(); } });
    const log = pino({ ...logOptions, level: "debug", serializers: { ...logOptions.serializers, res: pino.stdSerializers.res } }, stream);
    const res = new http.ServerResponse(new http.IncomingMessage(null as never));
    res.statusCode = 418;
    Object.defineProperty(res, "headersSent", { value: true }); // pino's res serializer reports statusCode once headers are sent
    log.info({ res }, "done");
    expect(JSON.parse(lines[0]).res.statusCode).toBe(418);
  });

  it("keeps a Date as an ISO string", () => {
    const { log, lines } = capture();
    const d = new Date("2026-01-02T03:04:05.000Z");
    log.info({ expiresAt: d, nested: { at: d } }, "d");
    const o = JSON.parse(lines[0]);
    expect(o.expiresAt).toBe("2026-01-02T03:04:05.000Z");
    expect(o.nested.at).toBe("2026-01-02T03:04:05.000Z");
  });

  it("does not stall on a 200 KB string without an at-sign (and truncates oversized strings)", () => {
    const big = "a".repeat(200 * 1024);
    const t0 = performance.now();
    expect(maskEmails(big)).toBe("a".repeat(64 * 1024) + "…[truncated]"); // never written in the clear
    const over = maskEmails("x@example.invalid " + "a".repeat(70 * 1024)); // above the scan cap: head masked, tail dropped
    expect(over.startsWith("[email] ")).toBe(true);
    expect(over.endsWith("…[truncated]")).toBe(true);
    expect(over.length).toBeLessThan(65 * 1024);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it("masks the longest valid address prefix when trailing text follows", () => {
    const inputs = [
      "user@example.com-0f8e7a6b-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
      "user@example.com.0f8e7a6b1c2d4e5f8a9b0c1d2e3f4a5b",
      "Contact user@example.com...thanks",
      "user@example.com.A",
      "user@" + "ab.".repeat(100) + "com", // domain run longer than 253 chars
    ];
    for (const input of inputs) {
      const out = maskEmails(input);
      expect(out).toContain("[email]");
      expect(out).not.toContain("user@");
    }
    expect(maskEmails("user@example.com-0f8e7a6b-1c2d-4e5f-8a9b-0c1d2e3f4a5b")).not.toContain("example");
    expect(maskEmails("user@example.com.0f8e7a6b1c2d4e5f8a9b0c1d2e3f4a5b")).not.toContain("example");
    expect(maskEmails("Contact user@example.com...thanks")).toBe("Contact [email]...thanks");
    expect(maskEmails("user@example.com.A")).toBe("[email]"); // ".A" is read as one more label (accepted over-masking)
  });

  it("over-masks a version-like token (accepted) and stays linear on many at-signs", () => {
    expect(maskEmails("node@20.11.30")).toBe("[email]");
    const t0 = performance.now();
    maskEmails("a@".repeat(30000));
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it("keeps the Zod and Prisma reductions and masks an e-mail inside err.message", () => {
    const { log, lines } = capture();
    const zerr = z.object({ n: z.number() }).safeParse({ n: "needle-value" }).error!;
    log.error({ err: zerr }, "zod");
    const zo = JSON.parse(lines[0]);
    expect(JSON.stringify(zo)).not.toContain("needle-value");
    expect(JSON.stringify(zo.err)).toBe(JSON.stringify(errorForLog(zerr)));

    class PrismaClientKnownRequestError extends Error {
      code = "P2002"; meta = { target: ["email"] }; clientVersion = "t";
      constructor(m: string) { super(m); this.name = "PrismaClientKnownRequestError"; }
    }
    log.error({ err: new PrismaClientKnownRequestError("Unique failed\n  data: { v: 1 }") }, "prisma");
    const po = JSON.parse(lines[1]);
    expect(po.err).toMatchObject({ type: "PrismaClientKnownRequestError", code: "P2002", meta: { target: ["email"] } });
    expect(JSON.stringify(po)).not.toContain("data: { v: 1 }");

    log.error({ err: new Error("cannot reach someone@example.invalid") }, "plain");
    expect(lines[2]).not.toContain("someone@example.invalid"); // stack frames may hold package@version paths, not addresses
    expect(JSON.parse(lines[2]).err.message).toBe("cannot reach [email]");
  });

  it("stays fast and correct on long address-character runs just under the scan cap", () => {
    const t0 = performance.now();
    const masked = maskEmails("a".repeat(65000) + "@x.io");
    const none = maskEmails("a".repeat(60000) + "@");
    expect(performance.now() - t0).toBeLessThan(50);
    expect(masked).toContain("[email]");
    expect(masked).not.toContain("@");
    expect(none).toBe("a".repeat(60000) + "@");
  });

  it("masks the old regex's coverage: one-character last label, labels over 63 chars, upper case, lists", () => {
    expect(maskEmails("a@b.c")).toBe("[email]");
    expect(maskEmails("user@gmail.c")).toBe("[email]");
    const long = maskEmails("user@" + "a".repeat(70) + ".com");
    expect(long).toBe("[email]");
    expect(maskEmails("USER@EXAMPLE.COM")).toBe("[email]");
    expect(maskEmails("a@x.io,b@y.io")).toBe("[email],[email]");
  });

  it("does not leave the local part in the clear when the 64 KB cut lands inside the address", () => {
    const tail = "user@example.com";
    const pad = " ".repeat(64 * 1024 - "user@example.c".length);
    const out = maskEmails(pad + tail);
    expect(out).not.toContain("user");
    expect(out).not.toContain("@");
    expect(out.endsWith("[email]…[truncated]")).toBe(true);
  });
});

describe("logger redaction gaps (YENI-46)", () => {
  it("never writes a string below the depth limit in the clear", () => {
    const { log, lines } = capture();
    log.info({ a: { b: { c: { d: { e: { f: { g: { h: "deep@example.invalid" } } } } } } }, arr: [[[[[[[["arr@example.invalid"]]]]]]]] }, "deep");
    expect(lines.join("")).not.toContain("deep@");
    expect(lines.join("")).not.toContain("arr@");
    expect(lines.join("")).not.toContain("example.invalid");
  });

  it("masks an Error under a key other than err", () => {
    const { log, lines } = capture();
    log.error({ failure: new Error("cannot reach someone@example.invalid"), nested: { cause: new Error("x y@example.invalid") } }, "boom");
    expect(lines.join("")).not.toContain("example.invalid");
    expect(JSON.parse(lines[0]).failure.message).toBe("cannot reach [email]");
  });

  it("masks objects and errors embedded in the message through %j and %o", () => {
    const { log, lines } = capture();
    log.info("payload %j", { to: "someone@example.invalid" });
    log.info("payload %o", { to: "other@example.invalid" });
    log.info({ id: 1 }, "with obj %j", { to: "third@example.invalid" });
    log.info("err %o", new Error("fail for fourth@example.invalid"));
    for (const l of lines) expect(l).not.toContain("example.invalid");
    expect(lines).toHaveLength(4);
  });

  it("masks a dotless address fragment left at the 64 KB cut", () => {
    for (const frag of ["user@exam", "user@", "user@example"]) {
      const out = maskEmails(" ".repeat(64 * 1024 - frag.length) + frag + "ple.com tail");
      expect(out.includes("user") || out.includes("@")).toBe(false);
      expect(out.endsWith("[email]…[truncated]")).toBe(true);
    }
  });

  it("masks the whole local part when it is longer than 64 characters", () => {
    const out = maskEmails("x " + "a".repeat(100) + "@example.invalid y");
    expect(out).toBe("x [email] y");
    expect(maskEmails("a".repeat(5000) + "@example.invalid")).toBe("[email]");
  });

  it("masks a fragment whose domain part ends in a dot at the 64 KB cut", () => {
    for (const frag of ["user@example.", "user@mail.example."]) {
      const out = maskEmails(" ".repeat(64 * 1024 - frag.length) + frag + "com tail");
      expect(out.includes("user") || out.includes("@") || out.includes("example")).toBe(false);
      expect(out.endsWith("[email]…[truncated]")).toBe(true);
    }
  });

  it("masks the whole local part (over 512 chars) when the cut lands on the fragment", () => {
    const frag = "b".repeat(600) + "@exam";
    const out = maskEmails(" ".repeat(64 * 1024 - frag.length) + frag + "ple.com tail");
    expect(out.includes("b") || out.includes("@")).toBe(false);
    expect(out.endsWith("[email]…[truncated]")).toBe(true);
    const t0 = performance.now();
    maskEmails("a".repeat(64 * 1024 - 1) + "@" + "a".repeat(100));
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it("masks an Error inside an array", () => {
    const { log, lines } = capture();
    log.error({ failures: [new Error("x someone@example.invalid")] }, "list");
    expect(lines.join("")).not.toContain("example.invalid");
    expect(JSON.parse(lines[0]).failures[0].message).toBe("x [email]");
  });
});
