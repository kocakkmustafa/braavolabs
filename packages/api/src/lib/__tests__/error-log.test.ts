import { describe, it, expect } from "vitest";
import { Writable } from "node:stream";
import pino from "pino";
import { z } from "zod";
import { errorForLog } from "../error-log";
import { logSerializers } from "../logger";
import { zodIssueSummary } from "../validation-log";

/**
 * BRA-205 — errors handed to the logger as OBJECTS are reduced to a safe shape:
 * the rejected value (Zod input, Prisma argument dump) never reaches a log line.
 */
const NEEDLE = "needle-value-must-not-be-logged";

class PrismaClientKnownRequestError extends Error {
  code: string;
  meta: Record<string, unknown>;
  clientVersion = "test";
  constructor(message: string, code: string, meta: Record<string, unknown>) {
    super(message);
    this.name = "PrismaClientKnownRequestError";
    this.code = code;
    this.meta = meta;
  }
}
class PrismaClientValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrismaClientValidationError";
  }
}

const prismaMessage = [
  "",
  "Invalid `prisma.user.create()` invocation:",
  "",
  "{",
  "  data: {",
  `    email: "${NEEDLE}",`,
  "  }",
  "}",
  "",
  "Unique constraint failed on the fields: (`email`)",
].join("\n");

describe("errorForLog", () => {
  it("passes non-Error values through unchanged", () => {
    expect(errorForLog("boom")).toBe("boom");
    expect(errorForLog(undefined)).toBeUndefined();
    expect(errorForLog({ a: 1 })).toEqual({ a: 1 });
  });

  it("keeps message and stack of an ordinary Error", () => {
    const out = errorForLog(new Error("plain failure")) as { message: string; stack: string; type: string };
    expect(out.message).toBe("plain failure");
    expect(out.type).toBe("Error");
    expect(out.stack).toContain("plain failure");
  });

  it("reduces a Prisma known-request error to type, code and field names", () => {
    const err = new PrismaClientKnownRequestError(prismaMessage, "P2002", { target: ["email"], modelName: "User" });
    const out = JSON.stringify(errorForLog(err));
    expect(out).not.toContain(NEEDLE);
    expect(out).toContain("PrismaClientKnownRequestError");
    expect(out).toContain("P2002");
    expect(out).toContain("email");
    expect(out).toContain("User");
    // the stack keeps frames only: no "<Name>: <message>" header line
    expect((errorForLog(err) as { stack: string }).stack).not.toMatch(/PrismaClientKnownRequestError:/);
  });

  it("reduces a Prisma validation error to its first line", () => {
    const err = new PrismaClientValidationError(prismaMessage);
    const out = errorForLog(err) as { message: string };
    expect(JSON.stringify(out)).not.toContain(NEEDLE);
    expect(out.message).toBe("Invalid `prisma.user.create()` invocation:");
  });

  it("does not copy arbitrary meta (only constraint/field names)", () => {
    const err = new PrismaClientKnownRequestError("x", "P2003", { target: "t", cause: NEEDLE, value: NEEDLE });
    expect(JSON.stringify(errorForLog(err))).not.toContain(NEEDLE);
  });

  it("redacts a ZodError or Prisma error wrapped as `cause`", () => {
    const bad = z.object({ token: z.string().refine(() => false, { message: `bad ${NEEDLE}` }) }).safeParse({ token: NEEDLE });
    if (bad.success) throw new Error("expected a failure");
    const wrapped = new Error("outer", { cause: bad.error });
    const wrapped2 = new Error("outer", { cause: new PrismaClientValidationError(prismaMessage) });
    expect(JSON.stringify(errorForLog(wrapped))).not.toContain(NEEDLE);
    expect(JSON.stringify(errorForLog(wrapped2))).not.toContain(NEEDLE);
    expect((errorForLog(wrapped) as { cause: { type: string } }).cause.type).toBe("ZodError");
  });

  it("drops object fields an arbitrary Error carries (ioredis command, http config/headers/response)", () => {
    const err = Object.assign(new Error("Connection is closed."), {
      code: "ECONNRESET",
      status: 502,
      command: { name: "publish", args: ["channel", NEEDLE] },
      config: { headers: { Authorization: `Bearer ${NEEDLE}` } },
      response: { data: NEEDLE },
      headers: { "x-api-key": NEEDLE },
    });
    const out = errorForLog(err) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain(NEEDLE);
    expect(out.code).toBe("ECONNRESET");
    expect(out.status).toBe(502);
    expect(out.message).toBe("Connection is closed.");
  });

  it("redacts errors inside an AggregateError and bounds the list", () => {
    const bad = new PrismaClientValidationError(prismaMessage);
    const agg = new AggregateError([bad, ...Array.from({ length: 10 }, (_, i) => new Error(`e${i}`))], "many");
    const out = errorForLog(agg) as { errors: unknown[] };
    expect(JSON.stringify(out)).not.toContain(NEEDLE);
    expect(out.errors.length).toBeLessThanOrEqual(5);
  });

  it("bounds a cause chain", () => {
    let e: Error = new Error("leaf");
    for (let i = 0; i < 10; i++) e = new Error(`n${i}`, { cause: e });
    let depth = 0;
    let cur: any = errorForLog(e);
    while (cur?.cause) { depth++; cur = cur.cause; }
    expect(depth).toBeLessThanOrEqual(3);
  });

  it("recognises the zod v4 core class name too", () => {
    const fake = Object.assign(new Error(`received ${NEEDLE}`), { name: "$ZodError", issues: [{ path: ["a"], code: "invalid_type", message: NEEDLE }] });
    const out = JSON.stringify(errorForLog(fake));
    expect(out).not.toContain(NEEDLE);
    expect(out).toContain("invalid_type");
  });
});

describe("zodIssueSummary path length", () => {
  it("caps a caller-supplied record key in the path", () => {
    const [issue] = zodIssueSummary([{ path: ["map", NEEDLE.repeat(20)], code: "invalid_type" }]);
    expect(issue.path.length).toBeLessThanOrEqual(120);
  });
});

describe("the real logger serializers", () => {
  function capture() {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb(); } });
    return { lines, log: pino({ serializers: logSerializers }, stream) };
  }

  it("redacts a Prisma error logged under `err` and under `error`", () => {
    const { lines, log } = capture();
    const err = new PrismaClientKnownRequestError(prismaMessage, "P2002", { target: ["email"] });
    log.error({ err }, "db failed");
    log.error({ error: err }, "db failed");
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).not.toContain(NEEDLE);
  });

  it("redacts a ZodError and an Error with object fields through the real serializers", () => {
    const { lines, log } = capture();
    const bad = z.object({ token: z.string().refine(() => false, { message: `bad ${NEEDLE}` }) }).safeParse({ token: NEEDLE });
    if (bad.success) throw new Error("expected a failure");
    const withFields = Object.assign(new Error("closed"), { command: { args: [NEEDLE] }, headers: { authorization: NEEDLE } });
    log.warn({ err: bad.error }, "validation");
    log.warn({ err: withFields }, "redis");
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).not.toContain(NEEDLE);
  });
});
