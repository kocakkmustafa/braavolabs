import { describe, expect, it } from "vitest";
import { clearToSend, faultOnly, sendOnlyCleared } from "../utils/crash-report";

const PRIVATE = /private|@example/;

describe("what a crash report holds", () => {
  it("only the fields named, and of the tags only those in their own form", () => {
    const report = faultOnly({
      event_id: "1", platform: "node", release: "1.2.3", message: "private", server_name: "private", user: { id: "private" },
      request: { url: "https://private" }, contexts: { a: { b: "private" } }, extra: { a: "private" }, breadcrumbs: [{ message: "private" }],
      transaction: "private",
      tags: {
        requestId: "0123456789abcdef0123456789abcdef", code: "SAVE_FAILED", source: "bullmq-failed", queue: "pipeline-runs", jobName: "execute-run",
        route: "/api/v1/runs/:id", tenant: "private",
      },
      exception: { values: [{
        type: "TypeError", value: "private", module: "private", mechanism: { type: "generic", handled: false, data: { a: "private" } },
        stacktrace: { frames: [{ filename: "/app/a.js", function: "run", lineno: 1, colno: 2, in_app: true, vars: { a: "private" }, context_line: "private", pre_context: ["private"] }] },
      }] },
    });
    expect(JSON.stringify(report)).not.toMatch(PRIVATE);
    expect(report!.tags).toEqual({
      requestId: "0123456789abcdef0123456789abcdef", code: "SAVE_FAILED", source: "bullmq-failed", queue: "pipeline-runs", jobName: "execute-run", route: "/api/v1/runs/:id",
    });
    expect(report!.exception.values[0]).toEqual({
      type: "TypeError", mechanism: { type: "generic", handled: false },
      stacktrace: { frames: [{ filename: "/app/a.js", module: undefined, function: "run", lineno: 1, colno: 2, in_app: true }] },
    });
  });

  it("free text in the place of a tag or of the class of the error stays behind", () => {
    const report = faultOnly({
      tags: { requestId: "private id", code: "private@example.invalid", source: "private text", queue: "Private 1", jobName: "private/1", route: "/private?q=1" },
      exception: { values: [{ type: "private text of a person" }, { type: "private@example.invalid" }, { type: 7 }] },
    });
    expect(report!.tags).toEqual({});
    expect(report!.exception.values.map(({ type }) => type)).toEqual(["Error", "Error", "Error"]);
  });

  it("the address of a page becomes the file of our code, or no address at all", () => {
    const files = [
      "https://app.example.invalid/_next/static/chunks/1.js?private", "https://app.example.invalid/runs/private?q=private",
      "chrome-extension://private/a.js", "node:internal/x", "file:///app/a.mjs", "/app/dist/a.js",
    ];
    const report = faultOnly({
      exception: { values: [{ type: "Error", stacktrace: { frames: files.map((filename) => ({ filename })) } }] },
      debug_meta: { images: [{ type: "sourcemap", code_file: files[0], debug_id: "d", other: "private" }, { type: "private" }] },
    }) as unknown as { exception: { values: [{ stacktrace: { frames: { filename: string }[] } }] }; debug_meta: unknown };
    expect(report.exception.values[0].stacktrace.frames.map(({ filename }) => filename))
      .toEqual(["app:///_next/static/chunks/1.js", "<page>", "<page>", "node:internal/x", "file:///app/a.mjs", "/app/dist/a.js"]);
    expect(report.debug_meta).toEqual({ images: [{ type: "sourcemap", code_file: "app:///_next/static/chunks/1.js", debug_id: "d" }] });
  });

  it("whatever is not the report of an error is none", () => {
    for (const event of [{ message: "private" }, { type: "transaction", exception: { values: [{ type: "Error" }] } }, { exception: { values: [] } }]) {
      expect(faultOnly(event)).toBeNull();
    }
  });
});

describe("the last door", () => {
  it("takes an envelope only when everything in it was cleared", async () => {
    const sent: unknown[] = [];
    const transport = { send: async (envelope: unknown) => { sent.push(envelope); return {}; } };
    sendOnlyCleared({ getTransport: () => transport });
    const good = clearToSend({ a: 1 });
    for (const items of [[], [[{}, { a: 1 }]], [[{}, "text"]], [[{}, good], [{}, { a: 1 }]]]) await transport.send([{}, items]);
    expect(sent).toEqual([]);
    await transport.send([{}, [[{}, good]]]);
    expect(sent).toHaveLength(1);
    expect(clearToSend(null)).toBeNull();
    expect(() => sendOnlyCleared(undefined)).not.toThrow();
  });
});
