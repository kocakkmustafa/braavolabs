import { once } from "node:events";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import { beforeAll, expect, it } from "vitest";
import { capturePairingHandle, pairingHeader, takePairingHandle } from "../handle";

const secret = "ab".repeat(32);
let port: number;
let finished: Request | undefined;
beforeAll(async () => {
  const app = express();
  app.set("trust proxy", (ip: string) => ip === "127.0.0.1");
  app.use("/untrusted", (req, _res, next) => {
    // A header alone never upgrades a direct HTTP request.
    Object.defineProperty(req, "secure", { value: false });
    next();
  });
  app.use(capturePairingHandle);
  app.use((req, _res, next) => {
    if (req.path === "/replace") {
      req.headers[pairingHeader] = secret;
      req.headersDistinct[pairingHeader] = [secret];
      req.rawHeaders.push(pairingHeader, secret);
    }
    next();
  });
  app.use(capturePairingHandle);
  app.use((req, res) => {
    if (req.path === "/abort") {
      finished = req;
      res.sendStatus(401);
      return;
    }
    const accepted = takePairingHandle(req) === secret;
    const replay = takePairingHandle(req) !== undefined;
    const leaked = JSON.stringify([req.headers, req.headersDistinct, req.rawHeaders]).includes(secret);
    res.json({ accepted, replay, leaked });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as AddressInfo).port;
  return () => new Promise<void>(resolve => server.close(() => resolve()));
});

function send(headers: Record<string, string | string[]>, path = "/", method = "GET") {
  return new Promise<{ body: string; cache?: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: {
      Authorization: "Bearer synthetic", "X-Forwarded-Proto": "https", [pairingHeader]: secret, ...headers,
    } }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ body, cache: res.headers["cache-control"] }));
    });
    req.on("error", reject);
    req.end();
  });
}

it.each(["GET", "POST"])("accepts a native %s handle once and scrubs all downstream header views", async method => {
  const { body, cache } = await send({}, "/", method);
  expect(JSON.parse(body)).toEqual({ accepted: true, replay: false, leaked: false });
  expect(cache).toContain("no-store");
});

const invalid: Array<[string, Record<string, string | string[]>, string?, string?]> = [
  ["replacement after first scrub", {}, "/replace"],
  ["duplicate", { [pairingHeader]: [secret, secret] }],
  ["joined", { [pairingHeader]: `${secret},${secret}` }],
  ["noncanonical", { [pairingHeader]: secret.toUpperCase() }],
  ["truncated", { [pairingHeader]: secret.slice(1) }],
  ["cookie", { Authorization: "", Cookie: "accessToken=synthetic" }],
  ["two bearer values", { Authorization: ["Bearer synthetic", "Bearer other"] }],
  ["ambiguous protocol", { "X-Forwarded-Proto": "https,http" }],
  ["untrusted proxy", {}, "/untrusted"],
  ["plain http", { "X-Forwarded-Proto": "http" }],
  ["query", {}, "/?side=phone"],
  ["wrong method", {}, "/", "PUT"],
];
it.each(invalid)("denies %s without retaining the credential", async (_name, headers, path, method) => {
  const { body } = await send(headers, path, method);
  expect(JSON.parse(body)).toEqual({ accepted: false, replay: false, leaked: false });
});

it("forgets a handle when auth ends the request early", async () => {
  await send({}, "/abort");
  if (!finished) throw new Error("Request did not reach auth");
  expect(takePairingHandle(finished)).toBeUndefined();
});
