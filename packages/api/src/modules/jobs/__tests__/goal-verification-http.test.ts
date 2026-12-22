import express from "express";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { publish } from "../../../../../../scripts/goal-verification.mjs";

const state = vi.hoisted(() => ({ directory: "", audit: vi.fn(), refusal: vi.fn(), member: vi.fn() }));
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, readFile: (path: string, enc: BufferEncoding) =>
    fs.readFile(path.replace("/run/braavolabs/goal-verification/", state.directory + "/"), enc) };
});
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (req: any, res: any, next: () => void) => {
  if (!req.headers.authorization) return res.sendStatus(401);
  req.auth = { tenantId: "tenant", userId: "owner" };
  next();
} }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../../lib/db", () => ({ prisma: { company: { findFirst: state.member }, activityLog: { create: state.audit } },
  tenantTx: (fn: (tx: unknown) => unknown) => fn("tx") }));
// The check itself: goal-budget-check.test.ts and goal-budget-check.db.test.ts.
vi.mock("../goal-budget-check", () => ({ budgetRefusal: state.refusal }));
vi.mock("../../../config/env", () => ({ env: {} }));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../../services/ai-client", () => ({}));
vi.mock("../../../services/provider-chain", () => ({}));
vi.mock("../../billing/metering", () => ({}));
vi.mock("../../run/transition", () => ({}));

const goalId = "gl_12345678-1234-4123-8123-123456789abc";
const companyId = "co_local";
const ids = ["tenant", "owner", companyId, goalId];
const budgetPosture = JSON.stringify({ version: "budget-posture-v2", companyId: "platform" });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const request = (revision: string) => ({ version: "goal-verification.v2", goalId, companyId, revision, nonce: "a".repeat(64), budgetPosture });

beforeEach(() => {
  vi.resetAllMocks();
  state.member.mockResolvedValue({ id: "platform" });
  state.refusal.mockResolvedValue(null);
});

type Harness = { publishPass(goal?: object, platformCompany?: string): Promise<string>; post(body: unknown): Promise<{ status: number; json: any }>; url: string };
async function setup(run: (h: Harness) => Promise<void>) {
  const { jobsRouter } = await import("../router");
  const app = express();
  app.use(express.json());
  app.use("/jobs", jobsRouter);
  app.use((err: any, _req: any, res: any, _next: any) => { res.status(err.statusCode ?? err.status ?? (err.name === "ZodError" ? 400 : 500)).json({}); });
  state.directory = await mkdtemp(join(tmpdir(), "goal-review-"));
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("no port");
    const url = `http://127.0.0.1:${address.port}/jobs/goal-verification`;
    const snapshot = join(state.directory, "snapshot");
    const evidence = join(state.directory, "proof");
    await writeFile(evidence, "independent test result");
    await run({
      url,
      publishPass: async (goal = {}, platformCompany = "platform") => {
        await writeFile(snapshot, JSON.stringify({ goal: { id: goalId, company_id: companyId, status: "WAITING", ledger: { awaitingVerification: true },
          reviewBudget: budgetPosture, reviewBudgetHash: sha(budgetPosture), ...goal }, tasks: [] }));
        return await publish(state.directory, ["pass", ...ids, platformCompany, snapshot, evidence], "reviewer") as string;
      },
      post: async body => {
        const res = await fetch(url, { method: "POST", headers: { authorization: "test", "content-type": "application/json" }, body: JSON.stringify(body) });
        expect(res.headers.get("cache-control")).toContain("no-store");
        return { status: res.status, json: await res.json() };
      },
    });
  } finally {
    server.close();
    await rm(state.directory, { recursive: true, force: true });
  }
}

it("reads an independent publication over HTTP and honors revocation during audit", () => setup(async ({ publishPass, post, url }) => {
  const body = request(await publishPass());
  expect((await fetch(url, { method: "POST" })).status).toBe(401);
  const { budgetPosture: _sent, ...bound } = body;
  const { result } = (await post(body)).json;
  expect(result).toMatchObject({ ...bound, verdict: "pass", budgetSha256: sha(budgetPosture) });
  expect(Object.keys(result)).toHaveLength(13); // the CLI counts them
  expect(state.refusal).toHaveBeenCalledWith("tx", { tenantId: "tenant", userId: "owner" }, JSON.parse(budgetPosture));
  // Access is decided on the platform company of the posture, not on the daemon's own id.
  expect(JSON.stringify(state.member.mock.calls)).toContain("platform");
  expect(JSON.stringify(state.member.mock.calls)).not.toContain(companyId);
  state.audit.mockImplementationOnce(() => publish(state.directory, ["revoke", ...ids], "reviewer"));
  expect((await post(body)).json).toEqual({ result: null, refused: "no-review" });
  expect((await post(body)).json).toEqual({ result: null, refused: "no-review" });
}));

it("never confirms a review whose budget the server refuses, before or during the audit", () => setup(async ({ publishPass, post }) => {
  const body = request(await publishPass());
  state.refusal.mockResolvedValue("budget-mismatch");
  expect((await post(body)).json).toEqual({ result: null, refused: "budget-mismatch" });
  expect(state.audit.mock.calls[0][0].data.details).toMatchObject({ matched: false, budgetRefused: "budget-mismatch", budgetCompanyId: "platform" });
  state.refusal.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce("budget-used");
  expect((await post(body)).json).toEqual({ result: null, refused: "budget-used" });
}));

it("does not return a record that expires or is withdrawn during the last budget check", () => setup(async ({ publishPass, post }) => {
  const body = request(await publishPass());
  const real = Date.now.bind(Date);
  const clock = vi.spyOn(Date, "now");
  try {
    state.refusal.mockResolvedValueOnce(null).mockImplementationOnce(async () => { clock.mockImplementation(() => real() + 300_001); return null; });
    expect((await post(body)).json).toEqual({ result: null, refused: "no-review" });
    expect(state.refusal).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); }
  expect((await post(body)).json.result).toMatchObject({ verdict: "pass" }); // still valid at the real time
  state.refusal.mockReset().mockResolvedValueOnce(null).mockImplementationOnce(async () => { await publish(state.directory, ["revoke", ...ids], "reviewer"); return null; });
  expect((await post(body)).json).toEqual({ result: null, refused: "no-review" });
}));

it("refuses old clients, unreadable postures, another posture and a company the caller is not in", () => setup(async ({ publishPass, post }) => {
  const body = request(await publishPass());
  const { version: _v, budgetPosture: _p, ...v1 } = body;
  expect((await post(v1)).status).toBe(400);
  expect((await post({ ...body, budgetPosture: "not json" })).status).toBe(400);
  expect((await post({ ...body, budgetPosture: budgetPosture + " " })).json).toEqual({ result: null, refused: "no-review" });
  expect(state.refusal).not.toHaveBeenCalled();
  state.member.mockResolvedValue(null);
  expect((await post(body)).status).toBe(404);
}));

it("publishes nothing for a posture of another platform company than the reviewer names", () => setup(async ({ publishPass }) => {
  await expect(publishPass({}, "platform-2")).rejects.toThrow("another platform company");
  // The old argument order, without the platform company, is refused too.
  await expect(publish(state.directory, ["pass", ...ids, "snapshot", "evidence"], "reviewer")).rejects.toThrow("Independent review required");
}));

it("publishes nothing for a missing, altered or old budget posture", () => setup(async ({ publishPass }) => {
  const v1 = JSON.stringify({ version: "budget-posture-v1" });
  for (const goal of [{ reviewBudget: undefined }, { reviewBudgetHash: "a".repeat(64) }, { reviewBudget: budgetPosture + " " }, { reviewBudget: v1, reviewBudgetHash: sha(v1) }])
    await expect(publishPass(goal)).rejects.toThrow("Missing or mismatched budget posture");
}));
