import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

// The answers below have the form a real n8n 3.6.8 gave on 2026-12-27 (a throw-away container, made-up flows): ids are
// text, an execution carries no workflow name, a waiting one carries a stop time, the plain list leaves running ones
// out, archived workflows stay in the list, and a retry is answered only when the repeated run has ended.
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { n8nAdapter } from "../adapters/n8n";
import { controlFailure } from "../adapters/types";

const FLOW = "zbgFimKo1GdvA4kZ", OLD = "Qw3rTy7uIoPaSdFg";
const run = (id: string, status: string, more: object = {}) => ({ id, finished: status === "success", mode: "webhook", retryOf: null,
  retrySuccessId: null, status, startedAt: "2026-12-27T09:35:01.000Z", stoppedAt: status === "running" ? null : "2026-12-27T09:35:02.000Z",
  workflowId: FLOW, waitTill: status === "waiting" ? "2026-12-27T10:35:02.000Z" : null, ...more });
const flow = (id: string, name: string, more: object = {}) => ({ id, name, active: true, isArchived: false, nodes: [], connections: {}, ...more });

let server: http.Server, port = 0, cfg: { baseUrl: string; apiKey: string; cursor: null };
let runs: any[], flows: any[], flowStatus: number, listStatus: number, asked: string[];
let onRetry: (res: express.Response) => void;
beforeAll(async () => {
  vi.stubEnv("EXTERNAL_ALLOW_INSECURE_HTTP", "true");
  const app = express();
  app.use((req, _res, next) => { asked.push(`${req.method} ${req.path}`); next(); });
  app.get("/api/v1/executions", (req, res) => void res.status(listStatus).json({ nextCursor: null,
    data: runs.filter(r => (r.status === "running") === (req.query.status === "running")) }));
  app.get("/api/v1/workflows", (req, res) => {
    if (flowStatus !== 200) return void res.status(flowStatus).json({ message: "Forbidden" });
    const at = Number(req.query.cursor ?? 0);
    res.json({ data: flows.slice(at, at + 1), nextCursor: at + 1 < flows.length ? String(at + 1) : null });
  });
  app.post("/api/v1/executions/:id/retry", (_req, res) => onRetry(res));
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => { server.closeAllConnections(); server.close(); vi.unstubAllEnvs(); });
beforeEach(() => {
  // A key of its own per test: names are remembered per connection.
  cfg = { baseUrl: `http://127.0.0.1:${port}`, apiKey: randomUUID(), cursor: null };
  asked = []; flowStatus = 200; listStatus = 200; runs = []; flows = [flow(OLD, "Old", { active: false, isArchived: true }), flow(FLOW, "Orders")];
  onRetry = res => void res.json({ id: "10", mode: "retry", retryOf: "9", status: "success" });
  vi.stubEnv("EXTERNAL_RETRY_STOP", "true"); vi.stubEnv("N8N_RUN_AUTHORITY", "true");
});
const lists = () => asked.filter(a => a.endsWith("/workflows")).length;

it("gives an execution the name of its workflow, also of an archived one, and asks for the names once", async () => {
  runs = [run("4", "error"), run("5", "running"), run("3", "success", { workflowId: OLD })];
  const named = async () => Object.fromEntries((await n8nAdapter.fetchExecutions(cfg)).executions.map(e => [e.externalId, e.workflowName]));
  expect(await named()).toEqual({ 4: "Orders", 5: "Orders", 3: "Old" });
  const first = lists();
  await named();
  expect(lists()).toBe(first);
  // A workflow made since then has its name at once.
  flows.push(flow("newFlow", "New")); runs.push(run("6", "error", { workflowId: "newFlow" }));
  expect((await named())[6]).toBe("New");
});

it("a key that may not list workflows still brings the executions, without names and without asking each time", async () => {
  runs = [run("4", "error")]; flowStatus = 403;
  for (let i = 0; i < 2; i++) {
    const [e] = (await n8nAdapter.fetchExecutions(cfg)).executions;
    expect(e).toMatchObject({ externalId: "4", status: "FAILED" });
    expect(e.workflowName).toBeUndefined();
  }
  expect(lists()).toBe(1);
});

it("a list that n8n no longer gives takes no known name away; a new name comes after ten minutes", async () => {
  const clock = vi.spyOn(Date, "now"), start = Date.now(), later = (minutes: number) => clock.mockReturnValue(start + minutes * 60_000);
  const name = async () => (await n8nAdapter.fetchExecutions(cfg)).executions[0].workflowName;
  try {
    runs = [run("4", "error")];
    later(0); expect(await name()).toBe("Orders");
    flows[1].name = "Renamed"; flowStatus = 503;
    later(61); expect(await name()).toBe("Orders");
    flowStatus = 200;
    later(65); expect(await name()).toBe("Orders");
    later(72); expect(await name()).toBe("Renamed");
  } finally { clock.mockRestore(); }
});

it("a waiting execution has no finish time, an ended one has", async () => {
  runs = [run("4", "waiting"), run("3", "success")];
  const { executions } = await n8nAdapter.fetchExecutions(cfg);
  expect(executions.map(e => [e.status, e.finishedAt])).toEqual([["RUNNING", undefined], ["COMPLETED", "2026-12-27T09:35:02.000Z"]]);
});

it("does not offer an archived workflow", async () => {
  expect(await n8nAdapter.discoverWorkflows!(cfg)).toEqual([{ id: FLOW, name: "Orders", active: true }]);
});

it("with the switches OFF everything is as before", async () => {
  vi.stubEnv("EXTERNAL_RETRY_STOP", ""); vi.stubEnv("N8N_RUN_AUTHORITY", "");
  runs = [run("4", "waiting")];
  const [e] = (await n8nAdapter.fetchExecutions(cfg)).executions;
  expect([e.workflowName, e.finishedAt]).toEqual([undefined, "2026-12-27T09:35:02.000Z"]);
  expect(asked).toEqual(["GET /api/v1/executions"]);
  expect(await n8nAdapter.discoverWorkflows!(cfg)).toHaveLength(2);
});

// n8n answers after the repeated run has ended; a proxy or our own time limit gives up earlier.
const lost = (res: express.Response) => void res.status(504).json({});
for (const status of ["running", "error"]) {
  it(`a retry without an answer is a retry when n8n shows the new execution (${status})`, async () => {
    runs = [run("9", "error"), run("8", "error", { retryOf: "9" })];
    onRetry = res => { runs.push(run("10", status, { retryOf: "9", mode: "retry" })); lost(res); };
    expect(await n8nAdapter.retryExecution!(cfg, "9")).toMatchObject({ ok: true, raw: { executionId: "9" } });
    expect(asked.filter(a => a.startsWith("POST"))).toHaveLength(1);
  });
}
it("without a new execution the outcome stays unknown, and an earlier repeat proves nothing", async () => {
  runs = [run("9", "error"), run("8", "error", { retryOf: "9" })];
  onRetry = lost;
  const err = await n8nAdapter.retryExecution!(cfg, "9").catch(e => e);
  expect(controlFailure(err)).toBe("UNKNOWN");
});
it("without a first look at the list the outcome stays unknown", async () => {
  runs = [run("9", "error"), run("8", "error", { retryOf: "9" })];
  listStatus = 503;
  onRetry = res => { listStatus = 200; lost(res); };
  expect(controlFailure(await n8nAdapter.retryExecution!(cfg, "9").catch(e => e))).toBe("UNKNOWN");
});
it("a refusal stays a refusal and is not looked up", async () => {
  runs = [run("9", "success")];
  onRetry = res => { runs.push(run("10", "running", { retryOf: "9" })); res.status(409).json({ message: "The execution succeeded, so it cannot be retried." }); };
  const err = await n8nAdapter.retryExecution!(cfg, "9").catch(e => e);
  expect(controlFailure(err)).toBe("REFUSED");
});
