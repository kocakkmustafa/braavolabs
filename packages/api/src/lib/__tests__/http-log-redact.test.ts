import { describe, it, expect } from "vitest";
import { Writable } from "node:stream";
import pino from "pino";
import pinoHttp from "pino-http";
import http from "node:http";
import { AddressInfo } from "node:net";
import { logOptions } from "../logger";
import { httpLogRedact } from "../http-log-redact";
import { SIGNATURE_HEADERS } from "../../modules/webhook/provider-signature";

// Every provider's own header, the older one HubSpot still sends, and the two voice webhooks.
const signatureHeaders = [...new Set([...Object.values(SIGNATURE_HEADERS).map((h) => h.toLowerCase()),
  "x-hubspot-signature", "x-vapi-signature", "x-braavo-voice-signature"])];

describe("pino-http access log redaction (YENI-20)", () => {
  it("masks nested email and authorization and keeps res.statusCode", async () => {
    const lines: string[] = [];
    const stream = new Writable({ write(c, _e, cb) { lines.push(c.toString()); cb(); } });
    const logger = pino({ ...logOptions, level: "debug" }, stream);
    const mw = pinoHttp({ logger, redact: httpLogRedact, customProps: () => ({ ctx: { user: { email: "c@example.invalid", authorization: "Bearer ctx-secret" } } }) });
    const server = http.createServer((req, res) => {
      (req as any).body = { profile: { email: "someone@example.invalid" }, nested: { deep: { email: "d@example.invalid" } } };
      mw(req, res);
      res.statusCode = 201;
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => {
      http.get({ port, headers: { authorization: "Bearer secret-token", cookie: "a=b" } }, (r) => { r.resume(); r.on("end", resolve); }).on("error", reject);
    });
    await new Promise((r) => setTimeout(r, 20));
    server.close();
    const out = lines.join("");
    const rec = JSON.parse(lines.find((l) => l.includes("request completed"))!);
    expect(rec.res.statusCode).toBe(201);
    expect(rec.req.headers.authorization).toMatch(/redacted/i);
    expect(out).not.toContain("secret-token");
    expect(out).not.toContain("ctx-secret");
    expect(out).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]+/);
  });
});

it("BRA-298 masks original transaction identifiers in both loggers", () => {
  for (const redact of [logOptions.redact, httpLogRedact]) {
    const lines: string[] = [];
    const stream = new Writable({ write(c, _e, cb) { lines.push(c.toString()); cb(); } });
    const logger = pino({ ...logOptions, redact, level: "info" }, stream);
    const field = { originalTransactionId: "213456789101112" };
    logger.info({ ...field, req: { body: { ...field, nested: field } } }, "restore");
    expect(lines.join("")).toContain("restore");
    expect(lines.join("")).not.toContain(field.originalTransactionId);
  }
});

it("OTO-09 b: every provider-native webhook signature header is masked in the access log", () => {
  const lines: string[] = [];
  const stream = new Writable({ write(c, _e, cb) { lines.push(c.toString()); cb(); } });
  const logger = pino({ ...logOptions, redact: httpLogRedact, level: "info" }, stream);
  const names = [...signatureHeaders, "x-webhook-signature", "stripe-signature", "x-bench-worker-token"];
  logger.info({ req: { headers: Object.fromEntries(names.map((h) => [h, "live-signature"])) } }, "hook");
  const logged = JSON.parse(lines.join("")).req.headers as Record<string, string>;
  // Compared by name, not counted: a new provider without a mask is named here.
  expect(names.filter((h) => logged[h] !== "[REDACTED]")).toEqual([]);
});
