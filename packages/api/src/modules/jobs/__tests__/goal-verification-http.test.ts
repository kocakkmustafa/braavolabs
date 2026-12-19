import express from "express";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { publish } from "../../../../../../scripts/goal-verification.mjs";

const state = vi.hoisted(() => ({ directory: "", audit: vi.fn() }));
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
vi.mock("../../../lib/db", () => ({ prisma: { company: { findFirst: async () => ({ id: "company" }) }, activityLog: { create: state.audit } } }));
vi.mock("../../../config/env", () => ({ env: {} }));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../../services/ai-client", () => ({}));
vi.mock("../../../services/provider-chain", () => ({}));
vi.mock("../../billing/metering", () => ({}));
vi.mock("../../run/transition", () => ({}));

it("reads an independent publication over HTTP and honors revocation during audit", async () => {
  const { jobsRouter } = await import("../router");
  const app = express();
  app.use(express.json());
  app.use("/jobs", jobsRouter);
  state.directory = await mkdtemp(join(tmpdir(), "goal-review-"));
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("no port");
    const goalId = "gl_12345678-1234-4123-8123-123456789abc";
    const companyId = "company";
    const ids = ["tenant", "owner", companyId, goalId];
    const snapshot = join(state.directory, "snapshot");
    const evidence = join(state.directory, "proof");
    const data = { goal: { id: goalId, company_id: companyId, status: "WAITING", ledger: { awaitingVerification: true } }, tasks: [] };
    await writeFile(snapshot, JSON.stringify(data));
    await writeFile(evidence, "independent test result");
    const revision = await publish(state.directory, ["pass", ...ids, snapshot, evidence], "reviewer");
    const body = { goalId, companyId, revision, nonce: "a".repeat(64) };
    const url = `http://127.0.0.1:${address.port}/jobs/goal-verification`;
    const read = async () => {
      const res = await fetch(url, { method: "POST", headers: { authorization: "test", "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(res.headers.get("cache-control")).toContain("no-store");
      return (await res.json() as any).result;
    };
    expect((await fetch(url, { method: "POST" })).status).toBe(401);
    expect(await read()).toMatchObject({ ...body, verdict: "pass" });
    state.audit.mockImplementationOnce(() => publish(state.directory, ["revoke", ...ids], "reviewer"));
    expect(await read()).toBeNull();
    expect(await read()).toBeNull();
  } finally {
    server.close();
    await rm(state.directory, { recursive: true, force: true });
  }
});
