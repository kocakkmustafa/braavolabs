/**
 * BRA-214/BRA-226: EXACT_ACTION_APPROVAL kapalıyken (canlı ayar) executeTool onay verildikten sonra
 * AYNI çağrı kapıya yeniden gelirse yeniden onay ister mi? (EVET: kapı APPROVED satıra bakmaz.)
 *
 * Karakterizasyon testi (yalnız executeTool halkası). Bayrak kapalıyken tek kullanımlık hibe yoktur
 * (tool-executor.ts, isExactActionApprovalEnabled dalı), yani kapı önceki APPROVED satırına hiç bakmaz.
 * DİKKAT: sıralı koşuda bu çağrı onay sonrası ikinci kez GELMEZ: onay bekleyen çağrıyı içeren adım COMPLETED yazılır
 * ve yeniden kuyruğa girince atlanır (pipeline/__tests__/sequential-approval-fate.test.ts). Yani sıralıda sonuç döngü
 * değil, onaylanan çağrının hiç çalışmamasıdır; yeniden onay isteme yalnız çağrı başka yoldan yeniden gelirse
 * (hiyerarşik checkpoint'ten sürme, elle adım yeniden koşma) görülür.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const approvalCreate = vi.hoisted(() => vi.fn());
const approvalRead = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: {
    approval: {
      create: (...a: unknown[]) => approvalCreate(...a),
      findFirst: (...a: unknown[]) => approvalRead(...a),
      findMany: (...a: unknown[]) => approvalRead(...a),
      updateMany: (...a: unknown[]) => approvalRead(...a),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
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
    company: { findFirst: vi.fn() },
  },
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));

import { executeTool } from "../tool-executor";

const handler = vi.fn().mockResolvedValue({ ok: true });
const tool = {
  name: "paid_x",
  description: "paid",
  inputSchema: { type: "object", properties: {} },
  meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true },
  handler,
};
const ctx = {
  runId: "run-1", runStepId: "step-1", companyId: "company-a", tenantId: "tenant-a",
  autonomy: "AUTONOMOUS" as const, extraTools: new Map([[tool.name, tool as never]]),
};

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.EXACT_ACTION_APPROVAL;
  let n = 0;
  approvalCreate.mockImplementation(async () => ({ id: `appr-${++n}` }));
  // Kapı bir APPROVED satırı bulsaydı bile bunu görmesi için okuma yolları APPROVED döndürür.
  approvalRead.mockResolvedValue({ id: "appr-1", status: "APPROVED", count: 1 });
});

describe("sıralı yol, bayrak KAPALI: onaylanmış harcama aynı çağrıda yeniden onay ister mi", () => {
  it("ilk çağrı: onay satırı açılır, işleyici çalışmaz", async () => {
    const res = await executeTool(tool.name, { q: "a" }, ctx);
    expect(res.status).toBe("PENDING_APPROVAL");
    expect(approvalCreate).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
  });

  it("onay APPROVED olduktan sonra AYNI çağrı yeniden gelir: ikinci onay satırı açılır (kapı APPROVED satıra bakmaz), işleyici hiç çalışmaz", async () => {
    const first = await executeTool(tool.name, { q: "a" }, ctx);
    expect(first.status).toBe("PENDING_APPROVAL");
    // (onay verildi: approvalRead APPROVED döndürüyor; koşu yeniden kuyruğa alındı; model aynı çağrıyı yineledi)
    const second = await executeTool(tool.name, { q: "a" }, ctx);
    expect(second.status).toBe("PENDING_APPROVAL");
    expect(approvalCreate).toHaveBeenCalledTimes(2);
    expect(handler).not.toHaveBeenCalled();
  });
});
