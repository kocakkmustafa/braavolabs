import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

const blocked = vi.hoisted(() =>
  vi.fn(() => {
    throw Error("Unexpected side effect");
  }),
);
const auth = vi.hoisted(() => vi.fn<RequestHandler>((_req, _res, next) => next()));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: auth }));
vi.mock("../../../lib/db", () => ({ tenantTx: blocked, prisma: new Proxy({}, { get: blocked }) }));
vi.mock("../../../lib/logger", () => ({ logger: { info: blocked, error: blocked } }));
vi.mock("../../company/company-capacity", () => ({ assertCompanyCapacity: blocked }));
vi.mock("../../company/agent-capacity", () => ({ assertAgentBatchCapacity: blocked }));
vi.mock("../../company/owner-seed", () => ({ seedCreatorAsOwner: blocked }));
vi.mock("../../agent/tool-policy", () => ({ assertSystemToolsRegistered: blocked }));
vi.mock("../../agent/claude", () => ({ runAgentLoop: blocked }));
vi.mock("../../../services/ai-client", () => ({ chat: blocked }));
vi.mock("../../../services/trial-llm", () => ({ tryConsumeTrialRun: blocked, commitTrialRun: blocked, refundTrialReservation: blocked }));
vi.mock("../../pipeline/executor", () => ({ executeStep: blocked }));

import { starterRouter } from "../starter.router";
import { STARTER_TEMPLATES } from "../starter-templates";
import { starterDemo } from "../starter-demo";

const localFetch = globalThis.fetch;
let server: http.Server;
let root: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/starters", starterRouter);
  const error: ErrorRequestHandler = (err, _req, res, _next) => {
    res.sendStatus(err.statusCode ?? 500);
  };
  app.use(error);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/starters`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", blocked);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(blocked).not.toHaveBeenCalled();
});

it("offers a standalone demo alongside each ordinary catalog item", async () => {
  const response = await localFetch(root);
  const body = (await response.json()) as { templates: { id: string; demoAvailable: boolean; trialCost: number }[] };
  expect(body.templates).toHaveLength(STARTER_TEMPLATES.length);
  for (const template of STARTER_TEMPLATES) {
    expect(body.templates).toContainEqual(expect.objectContaining({ id: template.id, demoAvailable: true, trialCost: template.trialCost }));
  }
  expect(auth).not.toHaveBeenCalled();
});

it.each(STARTER_TEMPLATES)("plays $id from fixed samples without signup, writes, tools, network or trial spend", async (template) => {
  const url = `${root}/${template.id}/demo`;
  const response = await localFetch(url);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const demo = (await response.json()) as NonNullable<ReturnType<typeof starterDemo>>;
  expect(demo).toMatchObject({
    version: "starter-demo.v1",
    mode: "demo",
    simulated: true,
    readOnly: true,
    label: expect.stringContaining("Demo"),
    company: { name: expect.stringContaining("Demo") },
    sampleRun: { costUsd: 0, trialRunsUsed: 0 },
  });
  expect(demo.sampleRun.steps.map((s) => s.agentRole)).toEqual(template.pipelines[0].steps.map((s) => s.agentRole));
  for (const step of demo.sampleRun.steps) {
    expect(step.output.trim()).not.toBe("");
    expect(demo.company.agents.some((a) => a.role === step.agentRole)).toBe(true);
  }
  expect(JSON.stringify(demo)).not.toMatch(
    /"(id|companyId|tenantId|runId|slug|tools|systemPrompt|config|enabled|trigger|writeMemoryKey)"|https?:/i,
  );
  const replay = await localFetch(`${url}?name=not-sample&tenantId=other`, { headers: { Authorization: "Bearer ignored" } });
  expect(await replay.json()).toEqual(demo);
  expect(auth).not.toHaveBeenCalled();
});

it("never falls back to clone on missing demos or mutation attempts", async () => {
  for (const path of ["unknown", "constructor", "__proto__"]) {
    expect((await localFetch(`${root}/${path}/demo`)).status).toBe(404);
  }
  expect((await localFetch(`${root}/content-studio/demo`, { method: "POST" })).status).toBe(404);
  expect(auth).not.toHaveBeenCalled();
});

it("refuses accidental demo submissions to the authenticated clone path", async () => {
  for (const body of [{ mode: "demo" }, starterDemo("content-studio"), { demo: true }]) {
    const response = await localFetch(`${root}/content-studio/clone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
  }
  const query = await localFetch(`${root}/content-studio/clone?mode=demo&mode=demo`, { method: "POST" });
  expect(query.status).toBe(400);
  expect(auth).toHaveBeenCalledTimes(4);
});

it.each(["starter-demo.v1", "other"])("rejects repeated demo versions with %s in query or body", async (other) => {
  const path = `${root}/content-studio/clone`;
  const query = await localFetch(`${path}?version=starter-demo.v1&version=${other}`, { method: "POST" });
  expect(query.status).toBe(400);
  const body = await localFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Sample", version: [other, "starter-demo.v1"] }),
  });
  expect(body.status).toBe(400);
});
