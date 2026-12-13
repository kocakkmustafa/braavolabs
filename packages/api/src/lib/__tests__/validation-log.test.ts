import { describe, it, expect, vi, beforeEach } from "vitest";
import { Writable } from "node:stream";
import pino from "pino";
import { z } from "zod";

/**
 * BRA-196 / M-35 — a validation failure logs the field path and the issue code,
 * never the rejected value. The sentinel below must never reach a log line.
 */
const SECRET = "needle-value-must-not-be-logged";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../logger", async (orig) => {
  const real = await orig<typeof import("../logger")>();
  return { ...real, logger: { ...real.logger, warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() } };
});

import { zodErrorForLog, zodIssueSummary } from "../validation-log";
import { logSerializers } from "../logger";

/** A schema whose failures echo the value in several different ways. */
const schema = z.object({
  mode: z.enum(["a", "b"]),
  literal: z.literal("exact"),
  email: z.string().email(),
  token: z.string().refine((v) => v.length > 100, { message: `bad token ${SECRET}` }),
  nested: z.object({ count: z.number().min(5) }),
});
const badInput = { mode: SECRET, literal: SECRET, email: SECRET, token: SECRET, nested: { count: SECRET } };

function failure(): z.ZodError {
  const r = schema.safeParse(badInput);
  if (r.success) throw new Error("expected the schema to reject the input");
  return r.error;
}

describe("zodIssueSummary / zodErrorForLog", () => {
  it("the raw zod error does echo the value (this is what must not be logged)", () => {
    expect(JSON.stringify(failure().issues)).toContain(SECRET);
    expect(failure().message).toContain(SECRET);
  });

  it("keeps only the field path and issue code", () => {
    const summary = zodIssueSummary(failure().issues);
    expect(JSON.stringify(summary)).not.toContain(SECRET);
    expect(summary).toContainEqual({ path: "mode", code: "invalid_value" });
    expect(summary).toContainEqual({ path: "nested.count", code: "invalid_type" });
    for (const i of summary) expect(Object.keys(i).sort()).toEqual(["code", "path"]);
  });

  it("uses <root> for whole-value issues", () => {
    const r = z.string().safeParse(SECRET.length);
    if (r.success) throw new Error("unexpected");
    expect(zodIssueSummary(r.error.issues)).toEqual([{ path: "<root>", code: "invalid_type" }]);
  });

  it("zodErrorForLog redacts a ZodError and ignores everything else", () => {
    const safe = zodErrorForLog(failure());
    expect(safe).not.toBeNull();
    expect(JSON.stringify(safe)).not.toContain(SECRET);
    expect(zodErrorForLog(new Error(`plain ${SECRET}`))).toBeNull();
    expect(zodErrorForLog("x")).toBeNull();
    expect(zodErrorForLog(null)).toBeNull();
  });

  it("also redacts a ZodError that is not instanceof this zod copy (duck-typed)", () => {
    const foreign = { name: "ZodError", message: `received ${SECRET}`, issues: [{ path: ["a", 0], code: "custom", message: SECRET }] };
    const safe = zodErrorForLog(foreign);
    expect(JSON.stringify(safe)).not.toContain(SECRET);
    expect(safe?.issues).toEqual([{ path: "a.0", code: "custom" }]);
  });
});

describe("app logger serializer", () => {
  function logLine(obj: object): string {
    let out = "";
    const stream = new Writable({ write(chunk, _enc, cb) { out += chunk.toString(); cb(); } });
    pino({ serializers: logSerializers }, stream).error(obj, "boom");
    return out;
  }

  it("a ZodError passed as `err` is written without the value", () => {
    const line = logLine({ err: failure(), path: "/x" });
    expect(line).not.toContain(SECRET);
    expect(line).toContain("invalid_value");
    expect(line).toContain("nested.count");
  });

  it("a ZodError passed as `error` is redacted too; plain strings pass through", () => {
    expect(logLine({ error: failure() })).not.toContain(SECRET);
    expect(logLine({ error: "a plain message" })).toContain("a plain message");
  });

  it("other errors keep their normal message and stack", () => {
    const line = logLine({ err: new Error("database is down") });
    expect(line).toContain("database is down");
    expect(line).toContain("stack");
  });
});

describe("registerZodTool validation failure log", () => {
  beforeEach(() => warn.mockClear());

  it("logs field names and codes only, not the rejected value", async () => {
    const { registerZodTool, getTool } = await import("../../modules/agent/registry");
    registerZodTool({
      name: "bra196_probe",
      description: "probe",
      inputSchema: { type: "object", properties: {} },
      zodSchema: schema,
      handler: async () => ({ ok: true }),
    } as never);
    const tool = getTool("bra196_probe")!;
    const result = (await tool.handler(badInput)) as { status?: string };
    expect(result.status).toBe("FAILED");
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls[0]);
    expect(logged).not.toContain(SECRET);
    expect(logged).toContain("invalid_value");
    expect(warn.mock.calls[0][0]).toMatchObject({ tool: "bra196_probe" });
  });
});
