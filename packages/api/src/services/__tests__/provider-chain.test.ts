/**
 * provider-chain unit tests (E2/T7 — plan §2.2 Karar B).
 *
 *   • classifyProviderError — the plan's classification table:
 *       429 → TRANSIENT · 401/402/403 → FAILOVER · 400 → FATAL
 *   • circuit breaker — 3 failures / 5min window opens, 5min cooldown,
 *     success resets (in-memory, tenant×provider).
 *   • buildTenantProviderChain — D-009-corrected order + privacy rule:
 *       BYOK default → fallbackOrder links → trial (FREE, counted) →
 *       system Anthropic (opt-in only) · OFFLINE_MODE strips cloud links.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const envMock = vi.hoisted(() => ({
  ANTHROPIC_API_KEY: "sk-ant-system-key" as string | undefined,
  CLAUDE_MODEL: "claude-sonnet-4-5-20250929",
  OFFLINE_MODE: false,
}));
vi.mock("../../config/env", () => ({ env: envMock }));

vi.mock("../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = vi.hoisted(() => ({
  aiConfigFindMany: vi.fn(),
  tenantFindUnique: vi.fn(),
}));
vi.mock("../../lib/db", () => ({
  prisma: {
    userAIConfig: {
      findMany: (...a: unknown[]) => db.aiConfigFindMany(...a),
    },
    tenant: { findUnique: (...a: unknown[]) => db.tenantFindUnique(...a) },
  },
}));

const decryptMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/encryption", () => ({
  decryptForTenant: (...a: unknown[]) => decryptMock(...a),
  encryptForTenant: vi.fn(() => "encrypted"),
}));

const tryConsumeTrialRunMock = vi.hoisted(() => vi.fn());
const commitTrialRunMock = vi.hoisted(() => vi.fn());
const refundTrialReservationMock = vi.hoisted(() => vi.fn());
vi.mock("../trial-llm", () => ({
  tryConsumeTrialRun: (...a: unknown[]) => tryConsumeTrialRunMock(...a),
  commitTrialRun: (...a: unknown[]) => commitTrialRunMock(...a),
  refundTrialReservation: (...a: unknown[]) => refundTrialReservationMock(...a),
}));

import {
  classifyProviderError,
  isFailoverEligible,
  recordProviderFailure,
  recordProviderSuccess,
  isProviderTripped,
  resetProviderCircuits,
  buildTenantProviderChain,
  listTenantProviderLinks,
  isCloudBlockedByLocalDefault,
  resolveTenantCompletionLink,
  commitTrialCompletion,
  extractProviderErrorStatus,
  ProviderExhaustedError,
  isHandoffTriggerEligible,
} from "../provider-chain";
import { ToolsUnsupportedError } from "../ai-client";

const TENANT = "tenant-chain";

interface RowSpec {
  provider: string;
  model: string;
  key?: string | null;
  isDefault?: boolean;
  fallbackOrder?: number | null;
  allowSystemFallback?: boolean;
  corrupt?: boolean;
  baseUrl?: string | null;
  createdAtDay?: number;
}

function seedRows(rows: RowSpec[], plan = "FREE"): void {
  const mapped = rows.map((r, i) => ({
    id: `row-${i}`,
    tenantId: TENANT,
    provider: r.provider,
    model: r.model,
    encryptedApiKey: r.key == null ? null : `enc:${i}`,
    baseUrl: r.baseUrl ?? null,
    isDefault: r.isDefault ?? false,
    fallbackOrder: r.fallbackOrder ?? null,
    allowSystemFallback: r.allowSystemFallback ?? false,
    createdAt: new Date(2026, 0, r.createdAtDay ?? i + 1),
  }));
  db.aiConfigFindMany.mockResolvedValue(mapped);
  db.tenantFindUnique.mockResolvedValue({ plan });
  decryptMock.mockImplementation((blob: string) => {
    const idx = Number(blob.split(":")[1]);
    const spec = rows[idx];
    if (!spec || spec.corrupt) throw new Error("bad key blob");
    return spec.key;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetProviderCircuits();
  envMock.ANTHROPIC_API_KEY = "sk-ant-system-key";
  envMock.OFFLINE_MODE = false;
  tryConsumeTrialRunMock.mockResolvedValue(null);
  seedRows([]);
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── Classification table (plan §2.2) ───

describe("classifyProviderError — TRANSIENT / FAILOVER / FATAL", () => {
  it("429 / 5xx / timeout / network → TRANSIENT (same-provider retry class)", () => {
    expect(classifyProviderError(new Error("GROQ API error 429: rate limited"))).toBe("TRANSIENT");
    expect(classifyProviderError(new Error("OPENAI API error 500: internal"))).toBe("TRANSIENT");
    expect(classifyProviderError(new Error("MISTRAL API error 503: overloaded"))).toBe("TRANSIENT");
    expect(classifyProviderError(new Error("ANTHROPIC API error 529: overloaded"))).toBe("TRANSIENT");
    expect(classifyProviderError(new Error("GROQ timeout after 60s. Provider unreachable."))).toBe(
      "TRANSIENT",
    );
    expect(
      classifyProviderError(new Error("OLLAMA unreachable at http://localhost:11434: ECONNREFUSED")),
    ).toBe("TRANSIENT");
  });

  it("a model that is gone (410) is no reason to ask another provider", () => {
    expect(classifyProviderError(new Error("GROQ API error 410"))).toBe("FATAL");
  });

  it("401 / 402 / 403 / quota / credit → FAILOVER (next chain link)", () => {
    expect(classifyProviderError(new Error("DEEPSEEK API error 401: invalid api key"))).toBe(
      "FAILOVER",
    );
    expect(
      classifyProviderError(new Error("OPENAI API error 402: insufficient_quota")),
    ).toBe("FAILOVER");
    expect(classifyProviderError(new Error("KIMI API error 403: access terminated"))).toBe(
      "FAILOVER",
    );
    expect(classifyProviderError(new Error("You exceeded your current quota_exceeded"))).toBe(
      "FAILOVER",
    );
    // SDK-style errors carry a numeric .status instead of a message code.
    const sdkErr = Object.assign(new Error("authentication_error"), { status: 401 });
    expect(classifyProviderError(sdkErr)).toBe("FAILOVER");
  });

  it("400-class request errors → FATAL (never chained — same request would fail everywhere)", () => {
    expect(classifyProviderError(new Error("GROQ API error 400: invalid request body"))).toBe(
      "FATAL",
    );
    expect(classifyProviderError(new Error("OPENAI API error 404: model not found"))).toBe("FATAL");
    expect(classifyProviderError(new Error("QWEN API error 422: unprocessable"))).toBe("FATAL");
    expect(
      classifyProviderError(new ToolsUnsupportedError("OLLAMA", "gemma3:4b", "no tools")),
    ).toBe("FATAL");
  });

  it("unknown errors default to TRANSIENT (transport retries already exhausted; chain is bounded)", () => {
    expect(classifyProviderError(new Error("something odd happened"))).toBe("TRANSIENT");
  });

  it("isFailoverEligible: everything except FATAL advances the chain", () => {
    expect(isFailoverEligible("TRANSIENT")).toBe(true);
    expect(isFailoverEligible("FAILOVER")).toBe(true);
    expect(isFailoverEligible("FATAL")).toBe(false);
  });
});

// ─── B3 handoff-trigger guard (only exercised indirectly today via
// pipeline/__tests__/executor-handoff-trigger.test.ts, which asserts the
// executor's behavior around a hand-built FAILOVER marker — it never
// varies the TRANSIENT-with-status vs. TRANSIENT-without-status boundary
// that isHandoffTriggerEligible itself encodes). ───

describe("extractProviderErrorStatus", () => {
  it("prefers a numeric .status over the message", () => {
    const err = Object.assign(new Error("ANTHROPIC API error 500: internal"), { status: 401 });
    expect(extractProviderErrorStatus(err)).toBe(401);
  });

  it("falls back to .statusCode when .status is absent", () => {
    const err = Object.assign(new Error("boom"), { statusCode: 429 });
    expect(extractProviderErrorStatus(err)).toBe(429);
  });

  it("parses the ai-client transports' own '<PROVIDER> API error NNN:' message format", () => {
    expect(extractProviderErrorStatus(new Error("GROQ API error 503: overloaded"))).toBe(503);
  });

  it("returns undefined when no status can be recovered at all", () => {
    expect(extractProviderErrorStatus(new Error("something odd happened"))).toBeUndefined();
    expect(extractProviderErrorStatus("a plain string, not even an Error")).toBeUndefined();
  });
});

describe("ProviderExhaustedError.wrap", () => {
  it("captures structured routing fields without retaining the raw provider cause", () => {
    const canary = "RAW-UPSTREAM-SECRET http://10.0.0.8";
    const cause = Object.assign(new Error(`OPENAI API error 402: ${canary}`), { status: 402 });
    const wrapped = ProviderExhaustedError.wrap("FAILOVER", "OPENAI", "gpt-4o", cause);

    expect(wrapped).toBeInstanceOf(ProviderExhaustedError);
    expect(wrapped.name).toBe("ProviderExhaustedError");
    expect(wrapped.classification).toBe("FAILOVER");
    expect(wrapped.status).toBe(402);
    expect(wrapped.provider).toBe("OPENAI");
    expect(wrapped.model).toBe("gpt-4o");
    expect(wrapped.original).not.toBe(cause);
    expect(wrapped.message).not.toContain(canary);
    expect(JSON.stringify(wrapped.original)).not.toContain(canary);
    expect(wrapped.message).toContain("OPENAI");
  });

  it("a default-TRANSIENT classification with no recoverable status still wraps, but status is undefined", () => {
    const wrapped = ProviderExhaustedError.wrap("TRANSIENT", "GROQ", "llama", new Error("something odd"));
    expect(wrapped.status).toBeUndefined();
  });
});

describe("isHandoffTriggerEligible — B3 trigger guard", () => {
  it("FAILOVER (auth/quota/credit) is always trigger-eligible", () => {
    const marker = ProviderExhaustedError.wrap("FAILOVER", "ANTHROPIC", "claude", new Error("401"));
    expect(isHandoffTriggerEligible(marker)).toBe(true);
  });

  it("TRANSIENT with a REAL recovered HTTP status is trigger-eligible", () => {
    const marker = ProviderExhaustedError.wrap(
      "TRANSIENT",
      "GROQ",
      "llama",
      new Error("GROQ API error 503: overloaded"),
    );
    expect(marker.status).toBe(503);
    expect(isHandoffTriggerEligible(marker)).toBe(true);
  });

  it("TRANSIENT with NO recoverable status (default-guess classification) is NOT trigger-eligible", () => {
    const marker = ProviderExhaustedError.wrap("TRANSIENT", "GROQ", "llama", new Error("something odd happened"));
    expect(marker.status).toBeUndefined();
    expect(isHandoffTriggerEligible(marker)).toBe(false);
  });

  it("FATAL is never trigger-eligible, even with a recovered status", () => {
    const marker = ProviderExhaustedError.wrap("FATAL", "GROQ", "llama", new Error("GROQ API error 400: bad request"));
    expect(isHandoffTriggerEligible(marker)).toBe(false);
  });

  it("a plain (unmarked) error is never trigger-eligible — only a ProviderExhaustedError marker qualifies", () => {
    expect(isHandoffTriggerEligible(new Error("some other bug"))).toBe(false);
    expect(isHandoffTriggerEligible(undefined)).toBe(false);
  });
});

// ─── Circuit breaker ───

describe("circuit breaker — 3 failures / 5min → open, 5min cooldown", () => {
  it("opens after the 3rd failure inside the window and closes after the cooldown", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-02T10:00:00Z"));

    recordProviderFailure(TENANT, "GROQ");
    recordProviderFailure(TENANT, "GROQ");
    expect(isProviderTripped(TENANT, "GROQ")).toBe(false);

    recordProviderFailure(TENANT, "GROQ");
    expect(isProviderTripped(TENANT, "GROQ")).toBe(true);

    // Cooldown expiry re-closes the circuit.
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(isProviderTripped(TENANT, "GROQ")).toBe(false);
  });

  it("failures outside the 5-minute window don't accumulate", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-02T10:00:00Z"));

    recordProviderFailure(TENANT, "GROQ");
    vi.advanceTimersByTime(6 * 60_000); // first failure ages out
    recordProviderFailure(TENANT, "GROQ");
    recordProviderFailure(TENANT, "GROQ");
    expect(isProviderTripped(TENANT, "GROQ")).toBe(false);
  });

  it("a success resets the failure count", () => {
    recordProviderFailure(TENANT, "GROQ");
    recordProviderFailure(TENANT, "GROQ");
    recordProviderSuccess(TENANT, "GROQ");
    recordProviderFailure(TENANT, "GROQ");
    recordProviderFailure(TENANT, "GROQ");
    expect(isProviderTripped(TENANT, "GROQ")).toBe(false);
  });

  it("state is keyed per tenant×provider — no cross-tenant blast radius", () => {
    for (let i = 0; i < 3; i++) recordProviderFailure(TENANT, "GROQ");
    expect(isProviderTripped(TENANT, "GROQ")).toBe(true);
    expect(isProviderTripped("other-tenant", "GROQ")).toBe(false);
    expect(isProviderTripped(TENANT, "OPENAI")).toBe(false);
  });
});

// ─── Chain building (D-009 order + privacy rule) ───

describe("buildTenantProviderChain — order + privacy", () => {
  it("orders links without decrypting, then resolves each credential once on demand", async () => {
    seedRows([
      { provider: "OPENAI", model: "gpt-4o", key: "sk-oai", fallbackOrder: 2 },
      { provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true },
      { provider: "GROQ", model: "llama-3.3-70b-versatile", key: "gsk-1", fallbackOrder: 1 },
    ]);

    const chain = await buildTenantProviderChain(TENANT);

    expect(chain.map((l) => [l.provider, l.source])).toEqual([
      ["DEEPSEEK", "byok-default"],
      ["GROQ", "byok-fallback"],
      ["OPENAI", "byok-fallback"],
    ]);
    expect(decryptMock).not.toHaveBeenCalled();
    expect(chain[0]!.config.apiKey).not.toBe("sk-ds");
    expect(chain[1]!.config.apiKey).not.toBe("gsk-1");
    expect(chain[0]!.config.getApiKey!()).toBe("sk-ds");
    expect(chain[0]!.config.getApiKey!()).toBe("sk-ds");
    expect(chain[1]!.config.getApiKey!()).toBe("gsk-1");
    expect(decryptMock).toHaveBeenCalledTimes(2);
  });

  it("rows WITHOUT fallbackOrder are stored keys, not chain members (failover default-OFF)", async () => {
    seedRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true },
      { provider: "GROQ", model: "llama-3.3-70b-versatile", key: "gsk-1", fallbackOrder: null },
    ]);

    const chain = await buildTenantProviderChain(TENANT);

    expect(chain).toHaveLength(1);
    expect(chain[0]!.provider).toBe("DEEPSEEK");
  });

  it("BYOK tenant receives only its own configured provider", async () => {
    seedRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true },
    ]);
    const chain = await buildTenantProviderChain(TENANT);

    expect(chain.map((l) => l.source)).toEqual(["byok-default"]);
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    expect(db.tenantFindUnique).not.toHaveBeenCalled();
  });

  it("adversarial allowSystemFallback=true and system keys still cannot append hosted links", async () => {
    seedRows([
      {
        provider: "DEEPSEEK",
        model: "deepseek-chat",
        key: "sk-ds",
        isDefault: true,
        allowSystemFallback: true,
      },
    ]);
    const chain = await buildTenantProviderChain(TENANT);

    expect(chain.map((l) => l.source)).toEqual(["byok-default"]);
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    expect(db.tenantFindUnique).not.toHaveBeenCalled();
  });

  it.each(["MANUAL_REVIEW", "INDIVIDUAL", "TEAM", "FREE", "BUSINESS"])(
    "BYOK-less %s tenant always receives an empty chain",
    async (plan) => {
      seedRows([], plan);
      tryConsumeTrialRunMock.mockResolvedValue({
        config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-trial" },
        remainingBefore: 1,
        remainingAfter: 0,
      });

      expect(await buildTenantProviderChain(TENANT)).toEqual([]);
      expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
      expect(db.tenantFindUnique).not.toHaveBeenCalled();
    },
  );

  it("a missing tenant row cannot trigger any system lookup or grant", async () => {
    seedRows([]);
    db.tenantFindUnique.mockResolvedValue(null);
    tryConsumeTrialRunMock.mockResolvedValue({
      config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-trial" },
      remainingBefore: 1,
      remainingAfter: 0,
    });

    expect(await buildTenantProviderChain(TENANT)).toEqual([]);
    expect(db.tenantFindUnique).not.toHaveBeenCalled();
  });

  it("cloud decrypt failure is deferred to use while local keyless rows remain usable", async () => {
    seedRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true, corrupt: true },
      { provider: "OLLAMA", model: "gemma3:4b", key: null, fallbackOrder: 1, baseUrl: "http://localhost:11434/v1" },
    ]);

    const chain = await buildTenantProviderChain(TENANT);

    expect(chain.map((l) => [l.provider, l.source])).toEqual([
      ["DEEPSEEK", "byok-default"],
      ["OLLAMA", "byok-fallback"],
    ]);
    expect(decryptMock).not.toHaveBeenCalled();
    expect(() => chain[0]!.config.getApiKey!()).toThrow(/credential/i);
    expect(chain[1]!.config).toMatchObject({ apiKey: "", baseUrl: "http://localhost:11434/v1" });
  });

  it("OFFLINE_MODE strips every cloud link — BYOK cloud rows, trial and system included", async () => {
    envMock.OFFLINE_MODE = true;
    seedRows([
      {
        provider: "DEEPSEEK",
        model: "deepseek-chat",
        key: "sk-ds",
        isDefault: true,
        allowSystemFallback: true,
      },
      { provider: "OLLAMA", model: "gemma3:4b", key: null, fallbackOrder: 1 },
    ]);

    const chain = await buildTenantProviderChain(TENANT);

    expect(chain.map((l) => l.provider)).toEqual(["OLLAMA"]);
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
  });

  it("legacy single-row tenant without isDefault resolves by createdAt (getTenantAIConfig parity)", async () => {
    seedRows([
      { provider: "GROQ", model: "llama-3.3-70b-versatile", key: "gsk-old", createdAtDay: 1 },
      { provider: "OPENAI", model: "gpt-4o", key: "sk-new", createdAtDay: 2 },
    ]);

    const chain = await buildTenantProviderChain(TENANT);

    expect(chain[0]).toMatchObject({ provider: "GROQ", source: "byok-default" });
  });
});

// ─── Compare-mode candidate listing (E2/T8 — plan §2.5) ───

describe("listTenantProviderLinks — configured providers as compare candidates", () => {
  it("returns ALL usable rows (fallbackOrder=NULL included) in default → fallbackOrder → createdAt order", async () => {
    seedRows([
      { provider: "OPENAI", model: "gpt-4o", key: "sk-oai", fallbackOrder: null, createdAtDay: 4 },
      { provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true, createdAtDay: 3 },
      { provider: "GROQ", model: "llama-3.3-70b-versatile", key: "gsk-1", fallbackOrder: 1, createdAtDay: 2 },
      { provider: "MISTRAL", model: "mistral-large-latest", key: "sk-mist", fallbackOrder: 2, createdAtDay: 1 },
    ]);

    const links = await listTenantProviderLinks(TENANT);

    expect(links.map((l) => [l.provider, l.source])).toEqual([
      ["DEEPSEEK", "byok-default"],
      ["GROQ", "byok-fallback"],
      ["MISTRAL", "byok-fallback"],
      ["OPENAI", "byok-fallback"], // stored key: candidate, even if not a chain member
    ]);
    expect(decryptMock).not.toHaveBeenCalled();
    expect(links[0]!.config.getApiKey!()).toBe("sk-ds");
    expect(links[3]!.config.getApiKey!()).toBe("sk-oai");
  });

  it("never contains trial/system links and defers corrupt cloud credentials to dial time", async () => {
    seedRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true, corrupt: true, allowSystemFallback: true },
      { provider: "OLLAMA", model: "gemma3:4b", key: null, baseUrl: "http://localhost:11434/v1" },
    ]);
    tryConsumeTrialRunMock.mockResolvedValue({
      config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-trial" },
      remainingBefore: 3,
      remainingAfter: 2,
    });

    const links = await listTenantProviderLinks(TENANT);

    expect(links.map((l) => l.provider)).toEqual(["DEEPSEEK", "OLLAMA"]);
    expect(decryptMock).not.toHaveBeenCalled();
    expect(() => links[0]!.config.getApiKey!()).toThrow(/credential/i);
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled(); // no trial leg in compare mode
  });

  it("OFFLINE_MODE strips cloud candidates, keeps local ones", async () => {
    envMock.OFFLINE_MODE = true;
    seedRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true },
      { provider: "OLLAMA", model: "gemma3:4b", key: null },
    ]);

    const links = await listTenantProviderLinks(TENANT);

    expect(links.map((l) => l.provider)).toEqual(["OLLAMA"]);
  });

  // SEC-BRA-04c: cascade / compare / handoff / takeover all read this list.
  it("local default → cloud candidates are dropped (cascade/compare/handoff never offer cloud)", async () => {
    seedRows([
      { provider: "OLLAMA", model: "gemma3:4b", key: null, isDefault: true, createdAtDay: 3 },
      { provider: "OPENAI", model: "gpt-4o", key: "sk-oai", fallbackOrder: 1, createdAtDay: 1 },
      { provider: "LMSTUDIO", model: "qwen", key: null, createdAtDay: 2 },
      { provider: "GROQ", model: "llama", key: "gsk-1", createdAtDay: 4 },
    ]);

    const links = await listTenantProviderLinks(TENANT);

    expect(links.map((l) => l.provider)).toEqual(["OLLAMA", "LMSTUDIO"]);
  });

  it("scenario A: no default row — old local (fallbackOrder null) + new cloud (fallbackOrder 1): list and chain agree", async () => {
    seedRows([
      { provider: "OLLAMA", model: "gemma3:4b", key: null, createdAtDay: 1 },
      { provider: "OPENAI", model: "gpt-4o", key: "sk-oai", fallbackOrder: 1, createdAtDay: 5 },
    ]);

    const list = await listTenantProviderLinks(TENANT);
    const chain = await buildTenantProviderChain(TENANT);

    expect(list.map((l) => l.provider)).toEqual(["OLLAMA"]);
    expect(chain.map((l) => l.provider)).toEqual(["OLLAMA"]);
  });

  it("CUSTOM-led list drops cloud; single local link and empty list pass through", async () => {
    seedRows([
      { provider: "CUSTOM", model: "my-model", key: null, isDefault: true, baseUrl: "http://gpu:8000/v1" },
      { provider: "ANTHROPIC", model: "claude", key: "sk-a", fallbackOrder: 1 },
    ]);
    expect((await listTenantProviderLinks(TENANT)).map((l) => l.provider)).toEqual(["CUSTOM"]);

    seedRows([{ provider: "OLLAMA", model: "gemma3:4b", key: null, isDefault: true }]);
    expect((await listTenantProviderLinks(TENANT)).map((l) => l.provider)).toEqual(["OLLAMA"]);

    seedRows([]);
    expect(await listTenantProviderLinks(TENANT)).toEqual([]);
  });

  it("isCloudBlockedByLocalDefault: true only for cloud providers behind a local default", async () => {
    seedRows([
      { provider: "OLLAMA", model: "gemma3:4b", key: null, isDefault: true },
      { provider: "OPENAI", model: "gpt-4o", key: "sk-oai", fallbackOrder: 1 },
    ]);
    expect(await isCloudBlockedByLocalDefault(TENANT, "OPENAI")).toBe(true);
    expect(await isCloudBlockedByLocalDefault(TENANT, "OLLAMA")).toBe(false);

    seedRows([{ provider: "OPENAI", model: "gpt-4o", key: "sk-oai", isDefault: true }]);
    expect(await isCloudBlockedByLocalDefault(TENANT, "ANTHROPIC")).toBe(false);
  });

  // SEC-BRA-04d (1): list head must equal the chain head (pickDefaultRow).
  it("no isDefault row: list head is the chain head (oldest), not the lowest fallbackOrder", async () => {
    seedRows([
      { provider: "OPENAI", model: "gpt-4o", key: "sk-oai", fallbackOrder: 1, createdAtDay: 5 },
      { provider: "GROQ", model: "llama", key: "gsk-1", fallbackOrder: null, createdAtDay: 1 },
    ]);
    const list = await listTenantProviderLinks(TENANT);
    const chain = await buildTenantProviderChain(TENANT);
    expect(list[0]).toMatchObject({ provider: "GROQ", source: "byok-default" });
    expect(list[0]!.provider).toBe(chain[0]!.provider);
    expect(list.map((l) => l.provider)).toEqual(["GROQ", "OPENAI"]);
  });

  it("several isDefault rows: list head is the oldest default (chain head)", async () => {
    seedRows([
      { provider: "OPENAI", model: "gpt-4o", key: "sk-oai", isDefault: true, fallbackOrder: 1, createdAtDay: 5 },
      { provider: "GROQ", model: "llama", key: "gsk-1", isDefault: true, fallbackOrder: 3, createdAtDay: 2 },
    ]);
    const list = await listTenantProviderLinks(TENANT);
    const chain = await buildTenantProviderChain(TENANT);
    expect(list[0]!.provider).toBe("GROQ");
    expect(chain[0]!.provider).toBe("GROQ");
  });

  it("no isDefault, old local head hides newer cloud (no leak via list head)", async () => {
    seedRows([
      { provider: "LMSTUDIO", model: "qwen", key: null, fallbackOrder: null, createdAtDay: 1 },
      { provider: "OPENAI", model: "gpt-4o", key: "sk-oai", fallbackOrder: 1, createdAtDay: 5 },
    ]);
    expect((await listTenantProviderLinks(TENANT)).map((l) => l.provider)).toEqual(["LMSTUDIO"]);
  });

  // SEC-BRA-04d (2)
  it("isCloudBlockedByLocalDefault: false when no keyed row exists for that cloud provider", async () => {
    seedRows([
      { provider: "OLLAMA", model: "gemma3:4b", key: null, isDefault: true },
      { provider: "GROQ", model: "llama", key: null, fallbackOrder: 1 }, // keyless cloud row
    ]);
    expect(await isCloudBlockedByLocalDefault(TENANT, "OPENAI")).toBe(false); // absent
    expect(await isCloudBlockedByLocalDefault(TENANT, "GROQ")).toBe(false); // no key
    seedRows([
      { provider: "OLLAMA", model: "gemma3:4b", key: null, isDefault: true },
      { provider: "GROQ", model: "llama", key: "gsk-1" },
    ]);
    expect(await isCloudBlockedByLocalDefault(TENANT, "GROQ")).toBe(true);
  });

  // SEC-BRA-04d (4)
  it("dropping cloud links never logs at warn level (list + chain in one request)", async () => {
    seedRows([
      { provider: "OLLAMA", model: "gemma3:4b", key: null, isDefault: true },
      { provider: "OPENAI", model: "gpt-4o", key: "sk-oai", fallbackOrder: 1 },
    ]);
    await listTenantProviderLinks(TENANT);
    await buildTenantProviderChain(TENANT);
    const { logger } = await import("../../lib/logger");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("cloud default → local fallbacks and cloud candidates are both kept (no regression)", async () => {
    seedRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true },
      { provider: "OPENAI", model: "gpt-4o", key: "sk-oai", fallbackOrder: 1 },
      { provider: "OLLAMA", model: "gemma3:4b", key: null, fallbackOrder: 2 },
    ]);

    const links = await listTenantProviderLinks(TENANT);

    expect(links.map((l) => l.provider)).toEqual(["DEEPSEEK", "OPENAI", "OLLAMA"]);
  });
});

// ─── D-013: honest single-completion resolution ───────────
//
// composer / run/:id/explain / company-builder called getTenantAIConfig
// directly and inherited its unconditional "no usable BYOK row → system
// Anthropic key" fallthrough — no plan-tier, allowSystemFallback OR counted-
// trial gate at all. resolveTenantCompletionLink closes that gap by returning
// the HEAD of the very same buildTenantProviderChain the run loop dials, so
// the single-completion surfaces obey the exact same D-009 policy (BYOK →
// counted trial → opt-in/PAID system → honest error) and can never drift.
// commitTrialCompletion mirrors runAgentLoop's consume-on-serve counter.

describe("resolveTenantCompletionLink — chain head, D-009 policy for one-shots (D-013)", () => {
  it("BYOK-keyed tenant → own default link (byok-default); no trial/system lookups", async () => {
    seedRows([{ provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true }]);

    const link = await resolveTenantCompletionLink(TENANT);

    expect(link.source).toBe("byok-default");
    expect(link.config).toMatchObject({ provider: "DEEPSEEK", model: "deepseek-chat" });
    expect(decryptMock).not.toHaveBeenCalled();
    expect(link.config.getApiKey!()).toBe("sk-ds");
    // No opt-in, has BYOK → the chain never consults the trial pool or the
    // tenant plan row for a system fallback.
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    expect(db.tenantFindUnique).not.toHaveBeenCalled();
  });

  it("keyless local BYOK row (Ollama) → usable as-is (byok-default), no trial/system lookups", async () => {
    seedRows([{ provider: "OLLAMA", model: "gemma3:4b", key: null, isDefault: true, baseUrl: "http://localhost:11434/v1" }]);

    const link = await resolveTenantCompletionLink(TENANT);

    expect(link.source).toBe("byok-default");
    expect(link.config).toMatchObject({ provider: "OLLAMA", apiKey: "", baseUrl: "http://localhost:11434/v1" });
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    expect(db.tenantFindUnique).not.toHaveBeenCalled();
  });

  it("BYOK-less tenant throws even when the historical trial mock says credit is available", async () => {
    seedRows([], "FREE");
    tryConsumeTrialRunMock.mockResolvedValue({
      config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-trial" },
      remainingBefore: 3,
      remainingAfter: 2,
    });

    await expect(resolveTenantCompletionLink(TENANT)).rejects.toThrow(/no ai provider configured/i);
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
  });

  it("HONESTY: BYOK-less FREE tenant with a SPENT trial → throws (no silent system-key completion)", async () => {
    seedRows([], "FREE");
    tryConsumeTrialRunMock.mockResolvedValue(null);

    await expect(resolveTenantCompletionLink(TENANT)).rejects.toThrow(/no ai provider configured/i);
  });

  it("HONESTY: corrupt BYOK remains tenant-owned and fails only when dialed", async () => {
    seedRows([{ provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true, corrupt: true, allowSystemFallback: false }]);

    const link = await resolveTenantCompletionLink(TENANT);
    expect(decryptMock).not.toHaveBeenCalled();
    expect(() => link.config.getApiKey!()).toThrow(/credential/i);
  });

  it("HONESTY: no ANTHROPIC_API_KEY and no usable BYOK → throws the historical 'not configured' error", async () => {
    envMock.ANTHROPIC_API_KEY = undefined;
    seedRows([], "BUSINESS");

    await expect(resolveTenantCompletionLink(TENANT)).rejects.toThrow(/no ai provider configured/i);
  });

  it("BYOK-less paid tenant cannot use the system Anthropic key", async () => {
    seedRows([], "BUSINESS");

    await expect(resolveTenantCompletionLink(TENANT)).rejects.toThrow(/no ai provider configured/i);
    expect(db.tenantFindUnique).not.toHaveBeenCalled();
  });

  it("BYOK tenant opted IN plus a corrupt key still never reaches a system key", async () => {
    seedRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true, corrupt: true, allowSystemFallback: true },
    ]);

    const link = await resolveTenantCompletionLink(TENANT);
    expect(link.provider).toBe("DEEPSEEK");
    expect(() => link.config.getApiKey!()).toThrow(/credential/i);
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
  });

  it("a healthy BYOK head ignores historical hosted-fallback flags without reserving or refunding trial credit", async () => {
    seedRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true, allowSystemFallback: true },
    ]);
    tryConsumeTrialRunMock.mockResolvedValue({
      config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-trial" },
      remainingBefore: 3,
      remainingAfter: 2,
    });

    const link = await resolveTenantCompletionLink(TENANT);

    expect(link.source).toBe("byok-default");
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    expect(refundTrialReservationMock).not.toHaveBeenCalled();
  });

  it("no stranded-reservation refund when trial was never reserved at all (BYOK-only chain, no allowSystemFallback)", async () => {
    seedRows([{ provider: "DEEPSEEK", model: "deepseek-chat", key: "sk-ds", isDefault: true }]);

    await resolveTenantCompletionLink(TENANT);

    expect(refundTrialReservationMock).not.toHaveBeenCalled();
  });
});

describe("retired trial completion hooks", () => {
  it("source='trial' is a compatibility no-op and cannot mutate a hosted counter", async () => {
    await commitTrialCompletion(TENANT, "trial");
    expect(commitTrialRunMock).not.toHaveBeenCalled();
  });

  it.each(["byok-default", "byok-fallback", "system"] as const)(
    "source='%s' → never touches the trial counter",
    async (source) => {
      await commitTrialCompletion(TENANT, source);
      expect(commitTrialRunMock).not.toHaveBeenCalled();
    },
  );

  it("never calls the historical counter even if that mock would fail", async () => {
    commitTrialRunMock.mockRejectedValue(new Error("db down"));
    await expect(commitTrialCompletion(TENANT, "trial")).resolves.toBeUndefined();
  });
});
