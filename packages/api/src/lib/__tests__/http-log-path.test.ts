import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import express from "express";
import pino from "pino";
import pinoHttp from "pino-http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { httpLogRedact, httpLogSerializers } from "../http-log-redact";
import { logOptions } from "../logger";

const lines: string[] = [];
const seen: { url?: string; query?: unknown; referer?: string } = {};
const app = express();
app.use(pinoHttp({
  logger: pino({ ...logOptions, level: "info" }, { write: (line) => { lines.push(line); } }),
  redact: httpLogRedact,
  serializers: httpLogSerializers,
}));
app.get("/health", (_req, res) => { res.sendStatus(200); });
app.get("/list/:id", (req, res) => {
  Object.assign(seen, { url: req.originalUrl, query: req.query, referer: req.headers.referer });
  req.log.info("inside");
  res.set("Content-Location", "/list/7?shade=sample-six").set("X-Kind", "plain").json({});
});
app.get("/go", (req, res) => { res.redirect(String(req.query.to)); });
app.get("/fail", (_req, res) => { res.sendStatus(503); });

let server: http.Server;

/** One request as it is typed: `fetch` would change the address and refuse the referrer. */
async function ask(path: string, headers: http.OutgoingHttpHeaders = {}) {
  const request = http.get({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path, headers });
  const [response] = (await once(request, "response")) as [http.IncomingMessage];
  response.resume();
  await once(response, "end");
  await expect.poll(() => lines.some((line) => line.includes('"responseTime"'))).toBe(true);
  return { response, text: lines.join(""), last: JSON.parse(lines.at(-1)!) };
}

beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
});
beforeEach(() => { lines.length = 0; });
afterAll(() => { server.close(); });

describe("the request log writes the path", () => {
  it("of the address that was asked for", async () => {
    const { text, last } = await ask("/list/7?colour=sample-one&shade=sample-two&sample-three");
    expect(last.req.url).toBe("/list/7");
    expect(last.req).not.toHaveProperty("query");
    expect(text).not.toMatch(/sample-|colour|shade/);
    // Also in a line that is written while the request is answered.
    expect(lines).toHaveLength(2);
  });

  it.each(["referer", "referrer", "Referer"])("of the page it came from (%s)", async (name) => {
    const { text, last } = await ask("/health", { [name]: "https://app.example.invalid/start/page?colour=sample-four#sample-five" });
    expect(last.req.headers[name.toLowerCase()]).toBe("https://app.example.invalid/start/page");
    expect(text).not.toMatch(/sample-|colour/);
  });

  it("of the address it sends on to, and of the one the answer stands for", async () => {
    const target = "https://app.example.invalid/done?colour=sample-seven&next=/a?b";
    const sent = await ask("/go?to=" + encodeURIComponent(target));
    expect(sent.response.headers.location).toBe(target);
    expect(sent.last.res).toMatchObject({ statusCode: 302, headers: { location: "https://app.example.invalid/done" } });
    expect(sent.text).not.toMatch(/sample-|colour/);

    lines.length = 0;
    const fragment = await ask("/go?to=" + encodeURIComponent("/done#colour=sample-eight"));
    expect(fragment.last.res.headers.location).toBe("/done");
    expect(fragment.text).not.toMatch(/sample-|colour/);

    lines.length = 0;
    const listed = await ask("/list/7");
    expect(listed.last.res.headers["content-location"]).toBe("/list/7");
    expect(listed.text).not.toMatch(/sample-|shade/);
  });

  it.each([
    "x-original-url", "x-original-uri", "x-rewrite-url", "x-forwarded-url", "x-forwarded-uri", "x-forwarded-path",
    "x-envoy-original-path", "x-original-request-uri", "x-request-uri", "X-Original-URL",
  ])("of the original address that a proxy passes on (%s)", async (name) => {
    const { text, last } = await ask("/health", { [name]: "/start/page?colour=sample-ten#sample-eleven" });
    expect(last.req.headers[name.toLowerCase()]).toBe("/start/page");
    expect(text).not.toMatch(/sample-|colour/);
  });

  it("when the whole address stands in the request line", async () => {
    const { text, last } = await ask("http://app.example.invalid/health?colour=sample-nine");
    expect(last.req.url).toBe("http://app.example.invalid/health");
    expect(text).not.toMatch(/sample-|colour/);
  });

  it("and leaves the request and the answer as they are", async () => {
    const { response } = await ask("/list/7?colour=sample-one", { referer: "https://app.example.invalid/start?shade=sample-two" });
    expect(seen).toEqual({
      url: "/list/7?colour=sample-one", query: { colour: "sample-one" }, referer: "https://app.example.invalid/start?shade=sample-two",
    });
    expect(response.headers["content-location"]).toBe("/list/7?shade=sample-six");
  });
});

describe("the other fields of the request log", () => {
  it("stay: method, number, sender, headers, status, time and message", async () => {
    const { last } = await ask("/list/7?colour=sample-one", { "user-agent": "probe/1", "x-note": "what? #1" });
    expect(last).toMatchObject({
      msg: "request completed", responseTime: expect.any(Number),
      req: {
        id: expect.any(Number), method: "GET", url: "/list/7", params: {}, remoteAddress: "127.0.0.1", remotePort: expect.any(Number),
        headers: { "user-agent": "probe/1", "x-note": "what? #1", host: expect.stringContaining("127.0.0.1:") },
      },
      res: { statusCode: 200, headers: { "x-kind": "plain", "content-type": "application/json; charset=utf-8" } },
    });
  });

  it("stay for a health probe and for a failed request", async () => {
    const probe = await ask("/health");
    expect(probe.last).toMatchObject({ req: { method: "GET", url: "/health" }, res: { statusCode: 200 }, responseTime: expect.any(Number) });
    lines.length = 0;
    const failed = await ask("/fail?colour=sample-one");
    expect(failed.last).toMatchObject({
      msg: "request errored", req: { method: "GET", url: "/fail" }, res: { statusCode: 503 },
      err: { message: "failed with status code 503" }, responseTime: expect.any(Number),
    });
    expect(failed.text).not.toMatch(/sample-|colour/);
  });

  it("keep their masks", async () => {
    const { text, last } = await ask("/health", { authorization: "Bearer sample-one", cookie: "a=sample-two", "x-api-key": "sample-three" });
    expect(last.req.headers).toMatchObject({ authorization: "[REDACTED]", cookie: "[REDACTED]", "x-api-key": "[REDACTED]" });
    expect(text).not.toContain("sample-");
  });
});

it("the server's request log is made with these fields", () => {
  const source = readFileSync(fileURLToPath(new URL("../../index.ts", import.meta.url)), "utf8");
  const calls = source.match(/pinoHttp\(\{[\s\S]*?\n\}\)/g);
  expect(calls).toHaveLength(1);
  expect(calls![0]).toMatch(/^ {2}redact: httpLogRedact,$/m);
  expect(calls![0]).toMatch(/^ {2}serializers: httpLogSerializers,$/m);
});
