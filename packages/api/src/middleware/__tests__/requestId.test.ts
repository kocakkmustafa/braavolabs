import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import pino from "pino";
import pinoHttp from "pino-http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { httpLogRedact } from "../../lib/http-log-redact";
import { logger, logOptions } from "../../lib/logger";
import { initSentry, sentryErrorHandler, sentryRequestHandler } from "../../lib/sentry";
import { errorHandler } from "../error";
import { requestId } from "../requestId";

const sentry = vi.hoisted(() => ({
  setTag: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock("@sentry/node", () => ({
  init: vi.fn(),
  withScope: (callback: (scope: typeof sentry) => void) => callback(sentry),
  captureException: sentry.captureException,
}));

const access: string[] = [];
const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
const app = express();
app.use(requestId);
app.use(sentryRequestHandler);
app.use(pinoHttp({
  logger: pino({ ...logOptions, level: "info" }, { write: (line) => access.push(line) }),
  redact: httpLogRedact,
}));
app.get("/ok", (_req, res) => res.sendStatus(204));
app.get("/fail", () => { throw new Error("synthetic failure"); });
app.use(sentryErrorHandler);
app.use(errorHandler);

let server: ReturnType<typeof app.listen>;
let base: string;

beforeAll(async () => {
  vi.stubEnv("SENTRY_DSN", "https://public@example.invalid/1");
  initSentry();
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  access.length = 0;
  vi.clearAllMocks();
});

afterAll(() => {
  server.close();
  vi.unstubAllEnvs();
  errors.mockRestore();
});

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("HTTP request correlation (BRA-147)", () => {
  it.each([undefined, "beae8d90-56e8-410f-85d3-46e9f4a49231", "0123456789abcdef0123456789abcdef"])(
    "uses one ID across the 500 response, access log, error log and Sentry with input %s",
    async (incoming) => {
      const response = await fetch(base + "/fail", {
        headers: incoming ? { "X-Request-Id": incoming } : {},
      });
      const id = response.headers.get("X-Request-Id");
      expect(response.status).toBe(500);
      if (incoming) expect(id).toBe(incoming);
      else expect(id).toMatch(uuidV4);
      expect(await response.json()).toEqual({ error: "Internal server error", requestId: id });
      expect(errors).toHaveBeenCalledWith(expect.objectContaining({ requestId: id }), "Unhandled error");
      expect(sentry.captureException).toHaveBeenCalledOnce();
      expect(sentry.setTag).toHaveBeenCalledWith("requestId", id);
      expect(JSON.parse(access[0]).req.id).toBe(id);
    },
  );

  it("assigns independent server IDs when overlapping failures carry the same invalid ID", async () => {
    const incoming = "fake-private-token";
    const ids = await Promise.all([1, 2].map(async () => {
      const response = await fetch(base + "/fail", { headers: { "X-Request-Id": incoming } });
      expect(response.status).toBe(500);
      const id = response.headers.get("X-Request-Id");
      expect(id).toMatch(uuidV4);
      expect(await response.json()).toEqual({ error: "Internal server error", requestId: id });
      expect(sentry.setTag).toHaveBeenCalledWith("requestId", id);
      return id;
    }));
    expect(ids[0]).not.toEqual(ids[1]);
    expect(access.map((line) => JSON.parse(line).req.id).sort()).toEqual(ids.sort());
    expect(JSON.stringify([access, errors.mock.calls, sentry.setTag.mock.calls])).not.toContain(incoming);
  });

  it.each(["fake-private-token", "not an id", "a".repeat(128), "f".repeat(32) + ", " + "b".repeat(32)])(
    "replaces unsafe or ambiguous IDs without logging the original (%#)",
    async (incoming) => {
      const response = await fetch(base + "/ok", {
        headers: { "X-Request-Id": incoming, authorization: "Bearer private-sentinel" },
      });
      expect(response.status).toBe(204);
      const id = response.headers.get("X-Request-Id");
      expect(id).toMatch(uuidV4);
      expect(JSON.parse(access[0]).req.id).toBe(id);
      expect(access.join("")).not.toContain(incoming);
      expect(access.join("")).not.toContain("private-sentinel");
      expect(sentry.setTag).toHaveBeenCalledWith("requestId", id);
      expect(sentry.captureException).not.toHaveBeenCalled();
    },
  );
});
