/**
 * SEC-BRA-05 — her yeni Approval satırı DOĞRUDAN tenantId taşır (NOT NULL'a
 * daralma hazırlığı). Yalnız exact-action damgasına bağlı değil: bayrak kapalı
 * yollar (SPEND damgasız, EXTERNAL_CONTROL, INPUT, HANDOFF) da yazar.
 * Run için: kaynak taraması, tüm `run.create` / `approval.create` çağrıları
 * `tenantId` içerir (yeni bir yazım yolu eklenirse bu test kırılır).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const approvalCreate = vi.hoisted(() => vi.fn());
const createHandoff = vi.hoisted(() => vi.fn());
const resolveViable = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  tenantTx: async (fn: (tx: unknown) => unknown) => fn((await import("../../../lib/db")).prisma), // a card and its run in one unit
  prisma: {
    approval: { create: (...a: unknown[]) => approvalCreate(...a), deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
    run: {
      findFirst: async (args: { select: Record<string, boolean> }) => {
        const snap: Record<string, unknown> = {};
        for (const k of Object.keys(args.select)) snap[k] = k === "status" ? "RUNNING" : null;
        return snap;
      },
      updateMany: async () => ({ count: 1 }),
    },
    activityLog: { create: vi.fn().mockResolvedValue({}) },
    toolCall: { create: vi.fn().mockResolvedValue({}) },
    externalConnection: { findFirst: vi.fn().mockResolvedValue({ platform: "n8n", label: "Akış" }) },
    company: { findFirst: vi.fn() },
  },
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../run/handoff.service", () => ({
  createHandoff: (...a: unknown[]) => createHandoff(...a),
  resolveViableHandoffTarget: (...a: unknown[]) => resolveViable(...a),
}));

import { executeTool } from "../tool-executor";
import { maybeOpenAutoHandoff } from "../../run/handoff.trigger";
import { ProviderExhaustedError } from "../../../services/provider-chain";

const tool = (name: string) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: {} },
  meta: { requiresApproval: true, riskLevel: "high" as const, moneyTouching: true },
  handler: vi.fn(),
});
const ctx = (extra?: Map<string, never>) => ({
  runId: "run-1", runStepId: "step-1", companyId: "company-a", tenantId: "tenant-a",
  autonomy: "SUPERVISED" as const, ...(extra ? { extraTools: extra } : {}),
});
const created = () => approvalCreate.mock.calls[0][0].data as Record<string, unknown>;

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  approvalCreate.mockResolvedValue({ id: "appr-1" });
});

describe("Approval.tenantId doğrudan yazılır", () => {
  it("SPEND (damgasız, exact-action bayrağı kapalı)", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "false");
    const t = tool("ad_spend_x");
    const res = await executeTool(t.name, { budgetUsd: 5 }, ctx(new Map([[t.name, t as never]])));
    expect(res.status).toBe("PENDING_APPROVAL");
    expect(created().tenantId).toBe("tenant-a");
    expect(created().type).toBe("SPEND");
  });

  it("EXTERNAL_CONTROL", async () => {
    await executeTool("external_control", { connectionId: "c1", action: "PAUSE", targetId: "wf" }, ctx());
    expect(created().type).toBe("EXTERNAL_CONTROL");
    expect(created().tenantId).toBe("tenant-a");
  });

  it("INPUT (ask_user)", async () => {
    await executeTool("ask_user", { question: "Hangisi?" }, ctx());
    expect(created().type).toBe("INPUT");
    expect(created().tenantId).toBe("tenant-a");
  });

  // ONY-06 d / BRA-P0-05: this metadata key takes an INPUT approval out of the gates of a run (open-gate.ts).
  it("an agent cannot put the site question key into its INPUT approval", async () => {
    const forged = { scopedPermissionQuestion: { authority: {}, choice: {} } };
    await executeTool("ask_user", { question: "Which one?", ...forged, metadata: forged }, ctx());
    await executeTool("ask_user", { question: forged, ...forged } as never, ctx());
    expect(approvalCreate).toHaveBeenCalledTimes(2);
    for (const [{ data }] of approvalCreate.mock.calls) {
      expect(data.type).toBe("INPUT");
      expect(Object.keys(data.metadata).sort()).toEqual(["question", "toolName"]);
      expect(typeof data.metadata.question).toBe("string");
    }
  });

  it("HANDOFF (otomatik devir) defterin tenantId'sini taşır", async () => {
    createHandoff.mockResolvedValue({ id: "h1", tenantId: "tenant-a" });
    resolveViable.mockResolvedValue({ provider: "OPENAI", model: "m" });
    const err = new ProviderExhaustedError("FAILOVER", 429, "ANTHROPIC" as never, "claude", new Error("x"));
    await maybeOpenAutoHandoff("run-1", err);
    expect(created().type).toBe("HANDOFF");
    expect(created().tenantId).toBe("tenant-a");
  });
});

const QUERY = new Set(["where", "some", "none", "every", "is", "isNot"]);
/**
 * True when the source gives something the type INPUT, in whatever way it is written later (create, createMany, upsert, update,
 * through its run, or handed to another file). Only a filter does not count: a `where` or a relation filter inside one.
 */
function writesInput(source: string): boolean {
  if (!/["'`]INPUT["'`]/.test(source)) return false;
  const named = (n: ts.Node | undefined) => (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : "");
  const says = (n: ts.Node): boolean => (ts.isStringLiteralLike(n) && n.text === "INPUT") || !!ts.forEachChild(n, says);
  const visit = (n: ts.Node): boolean => {
    if (ts.isPropertyAssignment(n) && QUERY.has(named(n.name))) return false;
    if ((ts.isPropertyAssignment(n) || ts.isVariableDeclaration(n)) && named(n.name) === "type" && n.initializer && says(n.initializer)) return true;
    return !!ts.forEachChild(n, visit);
  };
  return visit(ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest));
}

describe("source scan: who can write a site question (ONY-06 d, BRA-P0-05)", () => {
  const root = join(__dirname, "../../..");
  const sources = (readdirSync(root, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.includes("__tests__") && !f.includes("node_modules"))
    .map((f) => ({ f: f.split("\\").join("/"), s: readFileSync(join(root, f), "utf8") }));
  const having = (re: RegExp) => sources.filter(({ s }) => re.test(s)).map(({ f }) => f).sort();

  it("only the server's own site question module writes the key; a new writer has to be added here", () => {
    expect(having(/scopedPermissionQuestion/)).toEqual(["modules/approval/open-gate.ts"]);
    expect(having(/\[PERMISSION_QUESTION\]\s*:\s*\{/)).toEqual(["modules/approval/site-permission-request.ts", "modules/approval/site-question-open.ts"]);
  });

  it("only run/computer-wait.ts writes the key of a computer question; a new writer has to be added here", () => {
    expect(having(/computerQuestion/)).toEqual(["modules/approval/open-gate.ts"]);
    expect(having(/\[COMPUTER_QUESTION\]\s*:\s*\{/)).toEqual(["modules/run/computer-wait.ts"]);
  });

  it("the scan sees a write in each of these forms, and no filter", () => {
    const read = `tx.approval.findMany({ where: { tenantId, type: "INPUT" } });`;
    for (const s of [
      read, `const live = { approvals: { some: { OR: [{ type: "INPUT", id }] } } };`, `if (a.type === "INPUT") stop();`,
      `${read} tx.approval.create({ data: { runId, type: "SPEND" } });`,
      `tx.approval.upsert({ where: { id, type: "INPUT" }, update: {}, create: { runId, type: "SPEND" as const } });`,
    ]) expect(writesInput(s), s).toBe(false);
    for (const s of [
      `prisma.approval.create({ data: { ...stamp, runId, type: "INPUT" } });`,
      `prisma.approval.create({ select: { id: true }, data: { type: 'INPUT' as const, runId } });`,
      `tx.approval.createMany({ data: [{ type: "SPEND" }, { type: "INPUT" }] });`,
      `tx.approval.createManyAndReturn({ data: rows.map(r => ({ ...r, type: "INPUT" })) });`,
      `tx.approval.upsert({ where: { id }, update: {}, create: { type: "INPUT" } });`,
      `tx.approval.update({ where: { id }, data: { type: "INPUT" } });`,
      `const data = { type: "INPUT" }; tx.approval.create({ data });`,
      `const type = "INPUT"; tx.approval.create({ data: { runId, type } });`,
      `const repo = tx.approval; repo.create({ data: { "type": "INPUT" } });`,
      `openCard(tx, { runId, type: "INPUT" });`,
      `tx.approval.create({ data: { type: ask ? "INPUT" : "SPEND" } });`,
      `${read} tx.approval.create({ data: { type: "INPUT" } });`,
      `tx.run.create({ data: { approvals: ask ? { create: { type: "INPUT" } } : undefined } });`,
    ]) expect(writesInput(s), s).toBe(true);
  });

  it("INPUT approvals are created in four known places, and every metadata edit keeps the stored keys", () => {
    expect(sources.filter(({ s }) => writesInput(s)).map(({ f }) => f).sort()).toEqual([
      "modules/agent/question-limit.ts", "modules/agent/tool-executor.ts", "modules/approval/site-permission-request.ts", "modules/run/computer-wait.ts"]);
    // No approval write takes its metadata, or its whole data, from a request, a webhook or a tool input.
    const writes = sources.flatMap(({ f, s }) => [...s.matchAll(/\bapproval\.(?:create|update|updateMany|upsert)\(/g)]
      .map((m) => ({ f, block: s.slice(m.index, m.index + 1500).split(/\n\s*\}\);/)[0] })));
    expect(writes.length).toBeGreaterThanOrEqual(20);
    expect(writes.filter(({ block }) => /\breq\.|\.\.\.(?:body|input|scopedInput|payload|args|params)\b|metadata: (?:body|input|scopedInput|payload|args|params)\b/
      .test(block.replace(/req\.auth!?/g, ""))).map(({ f }) => f)).toEqual([]);
  });
});

describe("kaynak taraması: her run.create / approval.create tenantId yazar", () => {
  const root = join(__dirname, "../../..");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) { if (n !== "__tests__" && n !== "node_modules") walk(p); }
      else if (p.endsWith(".ts") && !p.endsWith(".test.ts")) files.push(p);
    }
  };
  walk(root);

  it("Run (4 yol; genel kapsam taraması — tool-executor SPEND'in tenantId'sini yalnız davranış testi kanıtlar, çünkü `...exactStamp` kalıbı taramayı da geçirir) ve Approval (5 yol) oluşturucuların veri bloğunda tenantId var", () => {
    const re = /\b(?:prisma|tx|db)\.(run|approval)\.create\(\s*\{/g;
    const found: Record<string, number> = { run: 0, approval: 0 };
    const missing: string[] = [];
    for (const f of files) {
      const s = readFileSync(f, "utf8");
      for (const m of s.matchAll(re)) {
        found[m[1]]++;
        const block = s.slice(m.index!, m.index! + 1500);
        const end = block.search(/\n\s*\}\);/);
        const body = end > 0 ? block.slice(0, end) : block;
        if (!/tenantId|buildApprovalStamp|\.\.\.\(exactStamp/.test(body)) missing.push(`${f}:${m[1]}`);
      }
    }
    expect(missing).toEqual([]);
    expect(found.run).toBeGreaterThanOrEqual(4);
    expect(found.approval).toBeGreaterThanOrEqual(5);
  });
});
