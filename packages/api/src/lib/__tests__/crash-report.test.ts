/**
 * What the server and the worker send to Sentry, seen from the other end: the real SDK posts to a listener on this machine,
 * and every request that arrives there counts. Synthetic data only.
 */
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as Sentry from "@sentry/node";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  yes: new Set<string>(),
  runs: new Map<string, { tenantId: string; ownerUserId: string | null }>(),
  down: false,
  reads: 0,
}));
vi.mock("../db", () => ({ prisma: {
  crashReportConsent: { findFirst: async ({ where }: { where: { userId?: string; tenantId: string } }) => {
    db.reads += 1;
    if (db.down) throw new Error("database away");
    // Like Prisma: a field that is undefined does not narrow the search.
    if (where.userId === undefined) return [...db.yes].some((key) => key.startsWith(`${where.tenantId}/`)) ? { userId: "somebody" } : null;
    return db.yes.has(`${where.tenantId}/${where.userId}`) ? { userId: where.userId } : null;
  } },
  run: { findFirst: async ({ where }: { where: { id: string; pipeline: { company: { tenantId: string } } } }) => {
    const run = db.runs.get(where.id);
    return run?.tenantId === where.pipeline.company.tenantId ? run : null;
  } },
} }));

import { runWithTenant, runWithoutTenant } from "../tenant-context";
import { withFaultSource } from "../crash-consent";
import { captureException, initSentry, sentryErrorHandler, sentryRequestHandler } from "../sentry";

const arrived: string[] = [];
const sentry = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; }).on("end", () => { arrived.push(body); res.end("{}"); });
});

const PRIVATE = ["ada@example.invalid", "Ada Example", "my secret plan", "203.0.113.7", "acme-corp", "private-session", "u-ada", "t-acme"];
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.id = "0123456789abcdef0123456789abcdef"; next(); });
app.use(sentryRequestHandler);
const api = express.Router();
api.use((req, _res, next) => {
  const user = req.headers["x-test-user"];
  if (!user) return next();
  req.auth = { userId: String(user), tenantId: "t-acme", role: "MEMBER" };
  runWithTenant("t-acme", next);
});
api.all("/things/:id/fail", async (req, _res, next) => {
  const cause = Object.assign(new TypeError(`cause of ${PRIVATE[1]}`), { email: PRIVATE[0] });
  next(Object.assign(new Error(`could not save "${PRIVATE[2]}" of ${PRIVATE[0]} in ${PRIVATE[4]}`, { cause }), { code: "SAVE_FAILED", detail: PRIVATE[2] }));
});
api.get("/fine", (_req, res) => { res.sendStatus(204); });
app.use("/api/v1/stuff", api);
app.use(sentryErrorHandler);
app.use(((_err, _req, res, _next) => { res.sendStatus(500); }) as express.ErrorRequestHandler);

let base = "";
const server = createServer(app);
/** Calls the failing route the way a browser would, with something private in every part of the request. */
const fail = async (headers: Record<string, string> = {}, extra: { query?: string; body?: object } = {}) => {
  const answer = await fetch(`${base}/api/v1/stuff/things/acme-corp/fail?name=Ada%20Example${extra.query ?? ""}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": PRIVATE[3], "user-agent": "Ada Example Browser", cookie: "NEXT_LOCALE=tr", ...headers },
    body: JSON.stringify({ email: PRIVATE[0], text: PRIVATE[2], ...extra.body }),
  });
  expect(answer.status).toBe(500);
};
/** Everything that reached the listener since the last look. */
const sent = async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  await Sentry.flush(2_000);
  return arrived.splice(0);
};
const reportIn = (envelope: string) => JSON.parse(envelope.trim().split("\n")[2]);

beforeAll(async () => {
  for (const s of [sentry, server]) { s.listen(0, "127.0.0.1"); await once(s, "listening"); }
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("SENTRY_DSN", `http://public@127.0.0.1:${(sentry.address() as AddressInfo).port}/1`);
  vi.stubEnv("SENTRY_TRACES_SAMPLE_RATE", "1"); // as an operator may still have it
  initSentry();
});
beforeEach(() => { db.yes.clear(); db.runs.clear(); db.down = false; db.reads = 0; arrived.length = 0; });
afterAll(async () => { vi.unstubAllEnvs(); await Sentry.close(1_000); sentry.close(); server.close(); });

describe("a fault of a signed-in person", () => {
  const ada = { "x-test-user": "u-ada" };

  it("is sent only with the yes of that account, and no longer once it is taken back", async () => {
    await fail(ada);
    expect(await sent()).toEqual([]);
    db.yes.add("t-acme/u-somebody-else").add("t-other/u-ada");
    await fail(ada);
    expect(await sent()).toEqual([]);
    db.yes.add("t-acme/u-ada");
    await fail(ada);
    expect(await sent()).toHaveLength(1);
    db.yes.delete("t-acme/u-ada");
    await fail(ada);
    expect(await sent()).toEqual([]);
  });

  it("is not sent when the answer cannot be read", async () => {
    db.yes.add("t-acme/u-ada");
    db.down = true;
    await fail(ada);
    expect(await sent()).toEqual([]);
  });

  it("does not pile up reads while many fail at once", async () => {
    await Promise.all(Array.from({ length: 60 }, () => withFaultSource({ req: { auth: { userId: "u-ada", tenantId: "t-acme" } } as never },
      async () => captureException(new Error("many")))));
    await sent();
    expect(db.reads).toBe(20);
    await fail(ada);
    await sent();
    expect(db.reads).toBe(21);
  });

  it("holds nothing about the person even with a yes", async () => {
    db.yes.add("t-acme/u-ada");
    await fail(ada);
    const [envelope] = await sent();
    for (const text of PRIVATE) expect(envelope).not.toContain(text);
  });

  it.each([
    ["a header", { authorization: "Bearer private-session" }, {}],
    ["a cookie", { cookie: "NEXT_LOCALE=tr; bv_access_token=private-session" }, {}],
    ["the address", {}, { query: "&ticket=private-session" }],
    ["the body", {}, { body: { refreshToken: "private-session" } }],
  ])("is not sent when only a credential in %s shows that there is one", async (_where, headers, extra) => {
    await fail(headers as Record<string, string>, extra);
    expect(await sent()).toEqual([]);
  });
});

it("a fault of a request that works for a workspace is not sent, though no person is known", async () => {
  runWithTenant("t-acme", () => captureException(new Error("somebody's"), {}, { req: { headers: {}, query: {}, body: {}, originalUrl: "/" } as never }));
  expect(await sent()).toEqual([]);
});

describe("a fault of the server itself", () => {
  it("is sent, with the kind of the error, the place in the code and nothing of the request", async () => {
    await fail();
    const all = await sent();
    expect(all).toHaveLength(1);
    for (const text of PRIVATE) expect(all[0]).not.toContain(text);
    const report = reportIn(all[0]);
    expect(Object.keys(report).sort()).toEqual(["environment", "event_id", "exception", "level", "platform", "release", "sdk", "tags", "timestamp"].filter((k) => k in report));
    expect(report.tags).toEqual({ requestId: "0123456789abcdef0123456789abcdef", code: "SAVE_FAILED", route: "/api/v1/stuff/things/:id/fail" });
    expect(report.exception.values.map((v: { type: string }) => v.type)).toEqual(["TypeError", "Error"]);
    const frames = report.exception.values[1].stacktrace.frames as Array<{ filename: string; lineno: number }>;
    expect(frames.some((f) => f.filename.endsWith("crash-report.test.ts") && f.lineno > 0)).toBe(true);
  });

  it("is sent from work outside of any request, but not from work for a workspace or a queue", async () => {
    runWithoutTenant("cron:sweep", () => captureException(new Error("own"), { source: "uncaughtException" }));
    expect(await sent()).toHaveLength(1);
    runWithTenant("t-acme", () => captureException(new Error("somebody's")));
    runWithoutTenant("worker:outreach", () => captureException(new Error("somebody's")));
    expect(await sent()).toEqual([]);
  });
});

describe("a fault of a job", () => {
  const job = (data: unknown) => ({ job: { id: "j-1", data } });
  const failed = (source: { job: { data?: unknown } | null }) => captureException(new Error(PRIVATE[2]),
    { queue: "pipeline-runs", jobId: "t-acme-run", jobName: "execute-run", source: "bullmq-failed", attemptsMade: 3 }, source);

  it("is sent only with the yes of the person who started the run", async () => {
    db.runs.set("r-1", { tenantId: "t-acme", ownerUserId: "u-ada" });
    failed(job({ runId: "r-1", tenantId: "t-acme" }));
    expect(await sent()).toEqual([]);
    db.yes.add("t-acme/u-ada");
    failed(job({ runId: "r-1", tenantId: "t-acme" }));
    const [envelope, ...more] = await sent();
    expect(more).toEqual([]);
    for (const text of [...PRIVATE, "r-1", "j-1"]) expect(envelope).not.toContain(text);
    expect(reportIn(envelope).tags).toEqual({ queue: "pipeline-runs", jobName: "execute-run", source: "bullmq-failed" });
  });

  it("is not sent when no person can be asked: started by the clock, another workspace, no run, no job", async () => {
    db.yes.add("t-acme/u-ada");
    db.runs.set("r-clock", { tenantId: "t-acme", ownerUserId: null }).set("r-other", { tenantId: "t-other", ownerUserId: "u-ada" });
    failed(job({ runId: "r-clock", tenantId: "t-acme" }));
    failed(job({ runId: "r-other", tenantId: "t-acme" }));
    failed(job({ runId: "r-clock" }));
    failed(job({ pipelineId: "p-1", tenantId: "t-acme" }));
    failed({ job: null });
    expect(await sent()).toEqual([]);
  });
});

describe("a fault nobody caught", () => {
  /** Leaves a rejected promise behind inside `run`, and reports it the way index.ts and worker.ts do. */
  async function forgotten(run: (leave: () => void) => void) {
    const others = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    try {
      const seen = new Promise<void>((resolve) => process.once("unhandledRejection", (reason) => {
        captureException(reason, { source: "unhandledRejection" });
        resolve();
      }));
      run(() => { void Promise.resolve().then(() => { throw new Error("forgotten"); }); });
      await seen;
    } finally {
      for (const listener of others) process.on("unhandledRejection", listener);
    }
  }

  it("still belongs to the request or the job that left it behind", async () => {
    const source = { req: { auth: { userId: "u-ada", tenantId: "t-acme" } } as never };
    await forgotten((leave) => withFaultSource(source, leave));
    await forgotten((leave) => withFaultSource({ job: { data: {} } }, leave));
    expect(await sent()).toEqual([]);
    db.yes.add("t-acme/u-ada");
    await forgotten((leave) => withFaultSource(source, leave));
    expect(await sent()).toHaveLength(1);
    await forgotten((leave) => leave());
    expect(await sent()).toHaveLength(1);
  });
});

describe("nothing else leaves", () => {
  it("no trace, no session, no statistics, no log, no measurement, no note, whatever the environment says", async () => {
    expect((await fetch(`${base}/api/v1/stuff/fine`)).status).toBe(204);
    Sentry.startSpan({ name: PRIVATE[2] }, () => undefined);
    Sentry.startSession();
    Sentry.captureSession();
    Sentry.endSession();
    Sentry.logger.info(PRIVATE[2]);
    Sentry.metrics.count("things", 1);
    Sentry.captureMessage(PRIVATE[2]);
    Sentry.captureCheckIn({ monitorSlug: "sweep", status: "ok" });
    expect(await sent()).toEqual([]);
  });

  it("nothing of the SDK that watches the process, the network or the machine is installed", () => {
    for (const name of ["Http", "NodeFetch", "Console", "OnUncaughtException", "OnUnhandledRejection", "RequestData", "Context", "LocalVariablesAsync", "ProcessSession"]) {
      expect(Sentry.getClient()!.getIntegrationByName(name), name).toBeUndefined();
    }
  });

  it("no credential that stands in the place of an error", async () => {
    const error = new Error("own");
    error.stack = "Error: own\n    at load (/srv/plugin?access_token=synthetic-credential-1/run.js:1:2)";
    captureException(error);
    const [envelope] = await sent();
    expect(envelope).toContain("/srv/plugin");
    expect(envelope).not.toContain("synthetic-credential-1");
  });

  it("no report made past captureException, and none the SDK makes about its own faults", async () => {
    Sentry.captureException(new Error(PRIVATE[2]));
    expect(await sent()).toEqual([]);
    Sentry.withScope((scope) => {
      scope.addEventProcessor(() => { throw new Error(PRIVATE[2]); });
      captureException(new Error("own"));
    });
    expect(await sent()).toEqual([]);
  });
});
