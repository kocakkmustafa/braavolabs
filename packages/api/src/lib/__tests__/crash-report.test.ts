/**
 * What the server and the worker send to Sentry, seen from the other end: the real SDK posts to a listener on this machine,
 * and every request that arrives there counts. Synthetic data only.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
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

/** The queue without Redis: what `createWorker` hands to BullMQ, to be called here. */
const queue = vi.hoisted(() => ({
  process: undefined as undefined | ((job: unknown) => Promise<void>), on: {} as Record<string, (...args: unknown[]) => void>,
}));
vi.mock("bullmq", () => ({
  Queue: class {},
  Worker: class {
    constructor(_name: string, process: (job: unknown) => Promise<void>) { queue.process = process; }
    on(event: string, listener: (...args: unknown[]) => void) { queue.on[event] = listener; return this; }
  },
}));
vi.mock("../redis", () => ({ redis: {} }));

import { runWithTenant, runWithoutTenant } from "../tenant-context";
import { withFaultSource } from "../crash-consent";
import { AppError } from "../../middleware/error";
import { createWorker } from "../queue";
import { captureException, initSentry, sentryErrorHandler, sentryRequestHandler } from "../sentry";

const arrived: string[] = [];
const sentry = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; }).on("end", () => { arrived.push(body); res.end("{}"); });
});

const PRIVATE = ["ada@example.invalid", "Ada Example", "my secret plan", "203.0.113.7", "acme-corp", "private-session", "u-ada", "t-acme"];
const app = express();
app.use((req, _res, next) => { req.id = "0123456789abcdef0123456789abcdef"; next(); });
/** index.ts has a route in front of the request handler: its faults reach the error handler alone. */
app.get("/early", (_req, _res, next) => next(new Error(PRIVATE[2])));
app.use(sentryRequestHandler);
app.use(express.json());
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
const forget = () => { void Promise.resolve().then(() => { throw new Error("forgotten"); }); };
api.post("/forget", (_req, res) => { forget(); res.sendStatus(204); });
api.get("/refused", (_req, _res, next) => next(new AppError(409, "taken")));
api.get("/fine", (_req, res) => { res.sendStatus(204); });
app.use("/api/v1/stuff", api);
app.get(["/api/v1/auth/*", "/api/v1/sso/*"], (_req, _res, next) => next(new Error("sign-in failed")));
app.use(sentryErrorHandler);
app.use(((_err, _req, res, _next) => { res.sendStatus(500); }) as express.ErrorRequestHandler);

let base = "";
const server = createServer(app);
/** Calls the failing route the way a browser would, with something private in every part of the request. */
const fail = async (headers: Record<string, string> = {}, extra: { query?: string; body?: object } = {}) => {
  const answer = await fetch(`${base}/api/v1/stuff/things/acme-corp/fail?name=Ada%20Example${extra.query ?? ""}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": PRIVATE[3], "user-agent": "Ada Example Browser", cookie: "NEXT_LOCALE=tr", ...headers },
    body: JSON.stringify({ note: PRIVATE[0], text: PRIVATE[2], ...extra.body }),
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

/** Lets `run` leave a rejected promise behind, and reports it the way index.ts and worker.ts do. */
async function forgotten(run: () => unknown) {
  const others = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  try {
    const seen = new Promise<void>((resolve) => process.once("unhandledRejection", (reason) => {
      captureException(reason, { source: "unhandledRejection" });
      resolve();
    }));
    await run();
    await seen;
  } finally {
    for (const listener of others) process.on("unhandledRejection", listener);
  }
}

describe("a fault of a service behind the server", () => {
  it("is sent without asking anybody, and nothing in it leads back to the request or the person", async () => {
    const err = Object.assign(new Error(`refused for ${PRIVATE[0]}`), { code: "MAIL_VERIFY_HTTP_401" });
    const req = { id: "0123456789abcdef0123456789abcdef", originalUrl: "/api/v1/auth/register", headers: {}, body: { email: PRIVATE[0] } } as never;
    await new Promise<void>((resolve) => sentryRequestHandler(req, {} as never, () => runWithTenant("t-acme", () => {
      captureException(err, { source: "account-mail" });
      captureException(err, { source: "account-mail" }, { server: true });
      resolve();
    })));
    const envelopes = await sent();
    expect(envelopes).toHaveLength(1); // the first one belongs to somebody
    expect(reportIn(envelopes[0]!).tags).toEqual({ code: "MAIL_VERIFY_HTTP_401", source: "account-mail" });
    for (const text of [...PRIVATE, "0123456789abcdef0123456789abcdef"]) expect(envelopes[0]).not.toContain(text);
    expect(db.reads).toBe(0);
  });
});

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

it("a fault in front of the request handler is asked about too", async () => {
  await fetch(`${base}/early`, { headers: { authorization: "Bearer private-session" } });
  expect(await sent()).toEqual([]);
  await fetch(`${base}/early`);
  expect(await sent()).toHaveLength(1);
});

describe("a fault while somebody signs in or signs up", () => {
  it.each(["/api/v1/auth/google/callback?code=1&state=2", "/api/v1/auth/login", "/api/v1/sso/start"])("is not sent: %s", async (path) => {
    expect((await fetch(`${base}${path}`)).status).toBe(500);
    expect(await sent()).toEqual([]);
  });

  it("is not sent from any other request that names an address", async () => {
    await fail({}, { body: { email: PRIVATE[0] } });
    expect(await sent()).toEqual([]);
  });
});

describe("a fault of the server itself", () => {
  it("is not what a refused request is", async () => {
    await fetch(`${base}/api/v1/stuff/refused`);
    expect(await sent()).toEqual([]);
  });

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

  it("is asked about by every worker that createWorker makes: the last failure, and what a job left behind", async () => {
    db.runs.set("r-1", { tenantId: "t-acme", ownerUserId: "u-ada" });
    createWorker("pipeline-runs", async () => forget());
    const run = { id: "j-1", name: "execute-run", attemptsMade: 1, data: { runId: "r-1", tenantId: "t-acme" } };
    const both = async () => {
      queue.on.failed!(run, new Error(PRIVATE[2]));
      queue.on.failed!(undefined, new Error("stalled")); // nobody can be asked
      await forgotten(() => { void queue.process!(run); });
      return sent();
    };
    expect(await both()).toEqual([]);
    db.yes.add("t-acme/u-ada");
    const all = await both();
    expect(all.map((envelope) => reportIn(envelope).tags.source).sort()).toEqual(["bullmq-failed", "unhandledRejection"]);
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
  const visit = (headers: Record<string, string> = {}) => fetch(`${base}/api/v1/stuff/forget`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ text: PRIVATE[2] }),
  });

  it("still belongs to the person whose request left it behind", async () => {
    await forgotten(() => visit({ "x-test-user": "u-ada" }));
    await forgotten(() => visit({ authorization: "Bearer private-session" }));
    expect(await sent()).toEqual([]);
    db.yes.add("t-acme/u-ada");
    await forgotten(() => visit({ "x-test-user": "u-ada" }));
    expect(await sent()).toHaveLength(1);
  });

  it("is sent without a yes when it belongs to nobody", async () => {
    await forgotten(() => visit());
    await forgotten(forget);
    expect(await sent()).toHaveLength(2);
  });

  it("is traced in the real server too: index.ts puts the request handler before every route and the error handler after them", () => {
    const index = readFileSync(join(__dirname, "../../index.ts"), "utf8");
    const places = ["app.use(sentryRequestHandler);", 'app.use("/api/v1", api);', "app.use(sentryErrorHandler);", "app.use(errorHandler);"]
      .map((line) => index.indexOf(`\n${line}\n`));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });
});

/** Runs an entry as the build writes it, with imports and calls in their order; tsx alone would move the calls below the imports. */
const ENTRY = `
  const Module = require("node:module"), ts = require("typescript"), file = process.argv[1];
  const entry = new Module(file);
  entry.filename = file;
  entry.paths = Module._nodeModulePaths(require("node:path").dirname(file));
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
  entry._compile(ts.transpileModule(require("node:fs").readFileSync(file, "utf8"), { compilerOptions }).outputText, file);
`;

describe("a fault while the process starts", () => {
  it.each(["index.ts", "worker.ts"])("of %s is sent before the process ends, and holds nothing but its place", async (entry) => {
    const src = join(__dirname, "../..");
    // A setting that the start refuses, with something private in the environment around it.
    const child = spawn(process.execPath, ["--require", "tsx/cjs", "--eval", ENTRY, join(src, entry)], {
      cwd: src, stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, SENTRY_DSN: process.env.SENTRY_DSN, TEAM_SEATS: "true", TEAM_SINGLE_SEAT_SINCE: "", EMAIL_FROM: PRIVATE[0] },
    });
    let said = "";
    child.stderr.on("data", (part) => { said += part; });
    const [code] = await once(child, "exit");
    expect(code).toBe(1);
    expect(said).toContain("TEAM_SEATS=true needs");
    const all = arrived.splice(0);
    expect(all).toHaveLength(1);
    const report = reportIn(all[0]);
    expect(report.tags).toEqual({ source: "startup" });
    expect(report.exception.values.map((v: { type: string }) => v.type)).toEqual(["Error"]);
    for (const text of [...PRIVATE, "TEAM_SEATS"]) expect(all[0]).not.toContain(text);
  }, 60_000);

  it("is left to the handlers of the running process once they are there", () => {
    const [ours] = process.listeners("uncaughtException").filter(({ name }) => name === "endOfStart");
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    ours!(new Error("later"), "uncaughtException");
    expect(process.listenerCount("uncaughtException")).toBeGreaterThan(1);
    expect(exit).not.toHaveBeenCalled();
    exit.mockRestore();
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
