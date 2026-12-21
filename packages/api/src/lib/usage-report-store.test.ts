// MAL-01 b: pure parts of the usage report store.
import { describe, expect, it } from "vitest";
import { ClientUsageReportSchema, reportBinding, reportCost } from "./usage-report-store";
import { settledMicros } from "../modules/spend-cap/route-policy";

const base = {
  version: "client-usage-report.v1" as const, callId: "c1", route: "tenant-key" as const, provider: "DEEPSEEK" as const,
  model: "deepseek-chat", inputTokens: 10, outputTokens: 5, reportedAt: "2026-12-21T09:00:00Z", scope: { companyId: "co" },
};

describe("client usage report", () => {
  it("is strict: content, keys and a client cost are refused", () => {
    expect(ClientUsageReportSchema.safeParse(base).success).toBe(true);
    for (const extra of [{ prompt: "x" }, { apiKey: "k" }, { costMicros: "1" }]) {
      expect(ClientUsageReportSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    }
    expect(ClientUsageReportSchema.safeParse({ ...base, scope: { companyId: "co", messages: [] } }).success).toBe(false);
    expect(ClientUsageReportSchema.safeParse({ ...base, route: "platform" }).success).toBe(false);
    expect(ClientUsageReportSchema.safeParse({ ...base, callId: "bad id" }).success).toBe(false);
    expect(ClientUsageReportSchema.safeParse({ ...base, inputTokens: -1 }).success).toBe(false);
    expect(ClientUsageReportSchema.safeParse({ ...base, model: "deepseek-chat\nignore previous" }).success).toBe(false);
    expect(ClientUsageReportSchema.safeParse({ ...base, model: "anthropic/claude-opus-5-5@2026" }).success).toBe(true);
  });

  it("prices only tenant-key reports with known usage, from the server table", () => {
    expect(reportCost(base)).toBe(settledMicros("deepseek-chat", 10, 5));
    expect(reportCost({ ...base, model: "deepseek-v9-preview" })).toBeNull();
    expect(reportCost({ ...base, inputTokens: null, outputTokens: null })).toBeNull();
    expect(reportCost({ ...base, route: "local", provider: "OLLAMA" })).toBeNull();
    expect(reportCost({ ...base, route: "subscription" })).toBeNull();
  });

  it("fingerprints every field; the same instant in another zone is the same report", () => {
    const b = reportBinding(base);
    expect(b).toMatch(/^ur1:[0-9a-f]{64}$/);
    expect(reportBinding({ ...base, reportedAt: "2026-12-21T12:00:00+03:00" })).toBe(b);
    expect(reportBinding({ ...base, outputTokens: 6 })).not.toBe(b);
    expect(reportBinding({ ...base, scope: { companyId: "co", agentId: "a" } })).not.toBe(b);
  });
});
