/**
 * BRA-P0-04b — GET /approvals: status doğrulaması, geriye uyum (düz dizi),
 * sayfalama (X-Next-Cursor), groupBy=run, tenant kapsamı, sızıntı yokluğu.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

const approvalFindMany = vi.hoisted(() => vi.fn());
const runFindMany = vi.hoisted(() => vi.fn());
const draftFindFirst = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: {
    approval: { findMany: (...a: unknown[]) => approvalFindMany(...a) },
    run: { findMany: (...a: unknown[]) => runFindMany(...a) },
    draft: { findFirst: (...a: unknown[]) => draftFindFirst(...a) },
  },
  tenantTx: vi.fn(),
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../middleware/require-permission", () => ({
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../external/control", () => ({ runControlAction: vi.fn() }));
vi.mock("../../../config/env", () => ({ env: { NODE_ENV: "test", OFFLINE_MODE: false } }));

import { approvalRouter } from "../router";
import { decodeCursor } from "../../run/list-cursor";

function getHandler(router: Router, path: string) {
  const layer = (router as any).stack.find((l: any) => l.route && l.route.path === path && l.route.methods.get);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void>;
}
const handler = getHandler(approvalRouter, "/");

async function invoke(query: Record<string, unknown> = {}, tenantId = "tenant-1") {
  const headers: Record<string, string> = {};
  const res: any = {
    statusCode: 200,
    body: undefined,
    setHeader(k: string, v: string) { headers[k] = v; },
    status(c: number) { this.statusCode = c; return this; },
    json(p: unknown) { this.body = p; return this; },
  };
  let nextErr: any;
  await handler({ auth: { tenantId, userId: "u", role: "admin" }, query }, res, (e?: any) => { nextErr = e; });
  return { res, headers, nextErr };
}

function ap(i: number, runId = `run-${i}`) {
  const t = new Date(Date.UTC(2026, 10, 9, 10, 0, 60 - i));
  return {
    id: `ap-${i}`, runId, type: "SPEND", status: "PENDING", description: "d", metadata: {}, createdAt: t,
    run: { id: runId, pipeline: { id: "p", name: `Pipe ${runId}`, company: { id: "c", name: "Co", config: { webhookSecret: "SECRET" } } } },
  };
}

beforeEach(() => {
  approvalFindMany.mockReset();
  runFindMany.mockReset();
  draftFindFirst.mockReset();
  draftFindFirst.mockResolvedValue(null);
  runFindMany.mockResolvedValue([]);
  approvalFindMany.mockResolvedValue([]);
});

describe("GET /approvals", () => {
  it.each(["bogus", "pending", "ALL", ""])("geçersiz status %j -> 400", async (s) => {
    const { nextErr } = await invoke({ status: s });
    expect(nextErr?.statusCode).toBe(400);
    expect(approvalFindMany).not.toHaveBeenCalled();
  });

  it.each(["PENDING", "APPROVED", "REJECTED", "EXPIRED"])("status %s geçerli", async (s) => {
    const { nextErr } = await invoke({ status: s });
    expect(nextErr).toBeUndefined();
    expect(approvalFindMany.mock.calls[0][0].where.status).toBe(s);
  });

  it("geçersiz limit / cursor / groupBy -> 400", async () => {
    for (const q of [{ limit: "0" }, { limit: "101" }, { limit: "x" }, { cursor: "zzz" }, { groupBy: "company" }]) {
      const { nextErr } = await invoke(q);
      expect(nextErr?.statusCode, JSON.stringify(q)).toBe(400);
    }
  });

  it("geriye uyum: parametresiz = düz dizi, varsayılan PENDING, sayfalama yok (yalnız 100 satır tavanı), başlık yok, sızıntı yok", async () => {
    approvalFindMany.mockResolvedValue([ap(1), ap(2), ap(3)]);
    const { res, headers } = await invoke();
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.map((a: any) => a.id)).toEqual(["ap-1", "ap-2", "ap-3"]);
    expect(res.body[0]).toHaveProperty("artifact");
    expect(res.body[0].run.pipeline.company.config).toEqual({ webhookSecretSet: true });
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
    expect(headers["X-Next-Cursor"]).toBeUndefined();
    const arg = approvalFindMany.mock.calls[0][0];
    // BRA-121: unpaged callers never load an unbounded list (cap 100, one extra row to detect a cut).
    expect(arg.take).toBe(101);
    expect(headers["X-Result-Truncated"]).toBeUndefined();
    expect(arg.where).toEqual({
      run: { pipeline: { company: { tenantId: "tenant-1", members: { some: { tenantId: "tenant-1", userId: "u" } } } } },
      status: "PENDING",
    });
  });

  it("parametresiz liste 100 satırda kesilir ve X-Result-Truncated işaretlenir; sayfalı çağrı etkilenmez", async () => {
    approvalFindMany.mockResolvedValue(Array.from({ length: 101 }, (_, i) => ap(i + 1)));
    const { res, headers } = await invoke();
    expect(res.body).toHaveLength(100);
    expect(res.body[99].id).toBe("ap-100");
    expect(headers["X-Result-Truncated"]).toBe("true");
    expect(headers["X-Next-Cursor"]).toBeUndefined();
    approvalFindMany.mockClear();
    approvalFindMany.mockResolvedValue([ap(1), ap(2)]);
    await invoke({ limit: "5" });
    expect(approvalFindMany.mock.calls[0][0].take).toBe(6);
  });

  it("tenant izolasyonu: where her zaman çağıran kiracıyı taşır", async () => {
    await invoke({ limit: "5" }, "tenant-X");
    expect(approvalFindMany.mock.calls[0][0].where.run).toEqual({ pipeline: { company: { tenantId: "tenant-X", members: { some: { tenantId: "tenant-X", userId: "u" } } } } });
  });

  it("limit: gövde dizi kalır, imleç X-Next-Cursor başlığında; son sayfada başlık yok", async () => {
    approvalFindMany.mockResolvedValue([ap(1), ap(2), ap(3)]);
    const first = await invoke({ limit: "2" });
    expect(Array.isArray(first.res.body)).toBe(true);
    expect(first.res.body).toHaveLength(2);
    expect(approvalFindMany.mock.calls[0][0].take).toBe(3);
    const cur = decodeCursor(first.headers["X-Next-Cursor"]);
    expect(cur).toEqual({ createdAt: ap(2).createdAt, id: "ap-2" });

    approvalFindMany.mockClear();
    approvalFindMany.mockResolvedValue([ap(3)]);
    const second = await invoke({ limit: "2", cursor: first.headers["X-Next-Cursor"] });
    expect(second.headers["X-Next-Cursor"]).toBeUndefined();
    expect(second.res.body.map((a: any) => a.id)).toEqual(["ap-3"]);
    expect(approvalFindMany.mock.calls[0][0].where.AND).toHaveLength(1);
  });

  it("groupBy=run: aynı koşunun onayları grup halinde; runTitle; nextCursor gövdede; run tekrarlanmaz", async () => {
    approvalFindMany.mockResolvedValue([ap(1, "run-A"), ap(2, "run-B"), ap(3, "run-A")]);
    const { res } = await invoke({ groupBy: "run" });
    expect(Object.keys(res.body).sort()).toEqual(["groups", "nextCursor"]);
    expect(res.body.nextCursor).toBeNull();
    expect(res.body.groups.map((g: any) => g.runId)).toEqual(["run-A", "run-B"]);
    expect(res.body.groups[0].runTitle).toBe("Pipe run-A");
    expect(res.body.groups[0].approvals.map((a: any) => a.id)).toEqual(["ap-1", "ap-3"]);
    expect(res.body.groups[0].approvals[0]).not.toHaveProperty("run");
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
  });

  it("groupBy=run + limit: nextCursor gövdede", async () => {
    approvalFindMany.mockResolvedValue([ap(1, "run-A"), ap(2, "run-A"), ap(3, "run-B")]);
    const { res } = await invoke({ groupBy: "run", limit: "2" });
    expect(res.body.groups).toHaveLength(1);
    expect(decodeCursor(res.body.nextCursor)?.id).toBe("ap-2");
  });
});

describe("GET /approvals: artifact lookup is per company, not per approval (BRA-121)", () => {
  it("four approvals of two companies run two draft queries and each approval gets its own company's draft", async () => {
    const mk = (i: number, runId: string) => ap(i, runId);
    approvalFindMany.mockResolvedValue([mk(1, "run-a1"), mk(2, "run-a2"), mk(3, "run-b1"), mk(4, "run-a3")]);
    runFindMany.mockResolvedValue([
      { id: "run-a1", pipeline: { companyId: "co-a" }, createdAt: new Date() },
      { id: "run-a2", pipeline: { companyId: "co-a" }, createdAt: new Date() },
      { id: "run-a3", pipeline: { companyId: "co-a" }, createdAt: new Date() },
      { id: "run-b1", pipeline: { companyId: "co-b" }, createdAt: new Date() },
    ]);
    draftFindFirst.mockImplementation(async (a: any) => ({
      type: "EMAIL", title: "draft of " + a.where.companyId, channel: "email", content: { body: "body of " + a.where.companyId },
    }));
    const { res, nextErr } = await invoke();
    expect(nextErr).toBeUndefined();
    expect(draftFindFirst).toHaveBeenCalledTimes(2);
    expect(draftFindFirst.mock.calls.map((c: any[]) => c[0].where.companyId).sort()).toEqual(["co-a", "co-b"]);
    const byId = new Map((res.body as any[]).map((r) => [r.id, r]));
    expect(JSON.stringify(byId.get("ap-1").artifact)).toContain("co-a");
    expect(JSON.stringify(byId.get("ap-4").artifact)).toContain("co-a");
    expect(JSON.stringify(byId.get("ap-3").artifact)).toContain("co-b");
    // Nothing ties the draft to the approval, and the answer says so.
    for (const id of ["ap-1", "ap-2", "ap-3", "ap-4"]) expect(byId.get(id).artifact).toMatchObject({ source: "draft", guessed: true });
  });

  it("does not call the content of the pending action itself a guess, and guesses nothing from an empty draft", async () => {
    const own = { ...ap(1, "run-a1"), metadata: { toolName: "send_email", input: { subject: "Hi", body: "Text" } } };
    approvalFindMany.mockResolvedValue([own, ap(2, "run-a2")]);
    runFindMany.mockResolvedValue([{ id: "run-a2", pipeline: { companyId: "co-a" }, createdAt: new Date() }]);
    draftFindFirst.mockResolvedValue({ type: "EMAIL", title: "Empty", channel: "email", content: {} });
    const { res } = await invoke();
    expect(res.body[0].artifact).toMatchObject({ source: "action", body: "Text" });
    expect(res.body[0].artifact).not.toHaveProperty("guessed");
    expect(res.body[1].artifact).toBeNull();
  });

  it("says when the content is longer than what is sent, and which fields it shows", async () => {
    const with_ = (i: number, input: unknown) => ({ ...ap(i, "run-a" + i), metadata: { toolName: "send_email", input } });
    approvalFindMany.mockResolvedValue([
      with_(1, { subject: "Hi", title: "Other", body: "b".repeat(20_001), amount: 5 }),
      with_(2, { title: "t".repeat(301), body: { hidden: true }, content: "Text" }),
      with_(3, { subject: "Hi", body: "b".repeat(20_000) }),
    ]);
    const { res } = await invoke();
    expect(res.body[0].artifact).toMatchObject({ cut: true, shows: ["subject", "body"] });
    expect(res.body[1].artifact).toMatchObject({ body: "Text", cut: true, shows: ["title", "content"] });
    expect(res.body[2].artifact.body).toHaveLength(20_000);
    expect(res.body[2].artifact).not.toHaveProperty("cut");
  });

  it("asks for the runs and the draft inside the workspace's own tenant", async () => {
    approvalFindMany.mockResolvedValue([ap(1, "run-a1")]);
    runFindMany.mockResolvedValue([{ id: "run-a1", pipeline: { companyId: "co-a" }, createdAt: new Date() }]);
    draftFindFirst.mockResolvedValue(null);
    await invoke({}, "tenant-7");
    expect(runFindMany.mock.calls.at(-1)![0].where).toMatchObject({ pipeline: { company: { tenantId: "tenant-7" } } });
    expect(draftFindFirst.mock.calls.at(-1)![0].where).toMatchObject({ company: { tenantId: "tenant-7" } });
  });
});

it("DGR-06: projects only system expirations into the authorized EXPIRED view", async () => {
  vi.stubEnv("APPROVAL_EXPIRY_NOTIFICATIONS", "true");
  try {
    const row = { ...ap(1), status: "REJECTED", decidedBy: null, decidedAt: new Date(),
      metadata: { closedBy: "system:expiry", input: { secret: "private" } } };
    approvalFindMany.mockResolvedValue([row]);
    const { res, nextErr } = await invoke({ status: "EXPIRED", groupBy: "run" });
    expect(nextErr).toBeUndefined();
    expect(approvalFindMany.mock.calls[0][0].where).toMatchObject({
      run: { pipeline: { company: { tenantId: "tenant-1", members: { some: { tenantId: "tenant-1", userId: "u" } } } } },
      OR: [{ status: "EXPIRED" }, { status: "REJECTED", decidedBy: null, decidedAt: { not: null },
        metadata: { path: ["closedBy"], equals: "system:expiry" } }],
    });
    expect(res.body.groups[0].approvals[0]).toMatchObject({ id: row.id, status: "EXPIRED", metadata: {} });
    expect(JSON.stringify(res.body)).not.toMatch(/private|closedBy|system:expiry/);
    expect((await invoke({ status: "REJECTED" })).res.body[0].status).toBe("REJECTED");
  } finally { vi.unstubAllEnvs(); }
});
