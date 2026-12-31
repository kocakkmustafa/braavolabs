import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as Sentry from "@sentry/nextjs";
import { onRequestError } from "../instrumentation";
import { startServerReports } from "./crash-reports-server";

/** The real SDK of the server, with a listener of this test at the end of it. */
const sent: string[] = [];
let listener: Server;
class SyntheticFault extends Error { override name = "SyntheticFault"; }

const serve = (headers: Record<string, string>, routePath = "/blog/[slug]") => onRequestError(
  new SyntheticFault("private-text of a person@example.invalid"),
  { path: "/blog/private-post?q=private-search", method: "GET", headers },
  { routerKind: "App Router", routePath, routeType: "render", renderSource: "react-server-components", revalidateReason: undefined });

describe("crash reports of the web server", () => {
  beforeAll(async () => {
    listener = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (part) => parts.push(part));
      req.on("end", () => { sent.push(Buffer.concat(parts).toString()); res.end("{}"); });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    process.env.SENTRY_DSN = `http://synthetic@127.0.0.1:${(listener.address() as AddressInfo).port}/1`;
    process.env.SENTRY_TRACES_SAMPLE_RATE = "1";
    startServerReports("synthetic-release");
  });
  beforeEach(() => { sent.length = 0; });
  afterAll(async () => {
    await Sentry.close(500);
    delete process.env.SENTRY_DSN;
    delete process.env.SENTRY_TRACES_SAMPLE_RATE;
    listener.close();
  });

  it("a public page that fails for a visitor is reported, with the pattern of the route and nothing of the request", async () => {
    await serve({ host: "www.braavolabs.com", "user-agent": "private-agent", cookie: "NEXT_LOCALE=en" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("SyntheticFault");
    expect(sent[0]).toContain('"route":"/blog/:slug"');
    expect(sent[0]).not.toMatch(/private-|person@|"user"|"request"|"breadcrumbs"|"contexts"|"server_name"|"value"/);
  });

  it("whatever can belong to an account is not: the host of the app, a session, an unknown host", async () => {
    for (const headers of [
      { host: "app.braavolabs.com" }, { host: "own.example.invalid" }, {} as Record<string, string>,
      { host: "www.braavolabs.com", authorization: "Bearer synthetic" },
      { host: "www.braavolabs.com", cookie: "NEXT_LOCALE=en; bv_access_token=synthetic" },
      { host: "www.braavolabs.com", cookie: "bv_refresh_token=synthetic" },
    ]) await serve(headers);
    expect(sent).toEqual([]);
  });

  it("nothing leaves past that door: no other capture, no traces, no sessions", async () => {
    Sentry.captureException(new SyntheticFault("private-text"));
    Sentry.captureMessage("private-text");
    Sentry.startSpan({ name: "private-page", forceTransaction: true }, () => undefined);
    Sentry.startSession();
    Sentry.captureSession();
    Sentry.endSession();
    await Sentry.flush(500);
    expect(sent).toEqual([]);
    for (const name of ["Http", "NodeFetch", "Console", "OnUncaughtException", "OnUnhandledRejection", "RequestData", "Context"]) {
      expect(Sentry.getClient()!.getIntegrationByName(name), name).toBeUndefined();
    }
  });
});
