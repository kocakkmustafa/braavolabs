/**
 * MAL-11 b: the compare and benchmark callers under a team model policy.
 * Multi-model compare (research compare and multiModel research) dispatches
 * through runAgentLoop, so each candidate call is decided and rechecked for the
 * actor bound where the work started: the request member (withTeamActor) or a
 * pipeline run's server-recorded owner (withRunOwnerActor), including the
 * fire-and-forget continuation startCompare uses. Unbound work and the
 * tenantless benchmark call shape stay refused; an unset policy changes nothing.
 * Real compareAcrossModels and runAgentLoop; synthetic keys, transport mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ member: vi.fn(), send: vi.fn(), links: vi.fn(), run: vi.fn(), user: vi.fn() }));
vi.mock("../../config/env", () => ({ env: { LLM_PROVIDER: "api", OFFLINE_MODE: false } }));
vi.mock("../../lib/logger", () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("../../lib/db", () => ({ prisma: {
  companyMember: { findFirst: m.member }, run: { findFirst: m.run }, user: { findFirst: m.user },
  userAIConfig: { findMany: vi.fn().mockResolvedValue([]) },
} }));
vi.mock("../../lib/ssrf", () => ({ safeExternalFetch: m.send, SsrfError: class extends Error {} }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../modules/agent/tool-executor", () => ({ executeTool: vi.fn() }));
vi.mock("../../modules/agent/registry", () => ({ getTool: vi.fn() }));
vi.mock("../../modules/agent/claude-local", () => ({ runLocalAgentLoop: vi.fn() }));
vi.mock("../provider-chain", async (original) => ({
  ...await original<typeof import("../provider-chain")>(), listTenantProviderLinks: m.links,
}));

import { compareAcrossModels } from "../multi-model";
import { runAgentLoop } from "../../modules/agent/claude";
import { withRunOwnerActor, withTeamActor } from "../team-model-policy";

const T = "team-tenant";
const allowed = { provider: "CEREBRAS" as const, model: "gpt-oss-120b" };
const other = { provider: "OPENAI" as const, model: "gpt-4o" };
const link = (p: typeof allowed | typeof other) => ({ provider: p.provider, source: "byok-default" as const, config: { ...p, apiKey: "synthetic" } });
const sentModels = () => m.send.mock.calls.map(c => JSON.parse(c[1].body)).map(b => [b.model, b.reasoning_effort]);
const ownedRun = { id: "run-1", ownerUserId: "owner", tenantId: T, pipeline: { companyId: "team", company: { tenantId: T } } };

beforeEach(() => {
  vi.resetAllMocks();
  m.member.mockResolvedValue({ user: { role: "ADMIN" } });
  m.user.mockResolvedValue({ role: "ADMIN" });
  m.run.mockResolvedValue(ownedRun);
  m.links.mockResolvedValue([link(allowed), link(other)]);
  m.send.mockImplementation(async () => Response.json({ choices: [{ message: { content: "answer" }, finish_reason: "stop" }] }));
  vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId: T, companyId: "team", allowed: [allowed], maxEffort: "medium" }]));
});
afterEach(() => vi.unstubAllEnvs());

const compare = () => compareAcrossModels(T, "task", {
  selections: [{ ...allowed, reasoningEffort: "high" }, other], maxCostUsd: 0.5,
});

describe("MAL-11 b multi-model compare", () => {
  it("dispatches a run's compare only as its owner: allowed model capped, other model refused, per-call recheck", async () => {
    // Fire-and-forget inside the bound context, the shape startCompare uses (there under a
    // request actor): the continuation keeps the actor and its per-call rechecks.
    let pending!: Promise<Awaited<ReturnType<typeof compare>>>;
    await withRunOwnerActor("run-1", T, async () => { pending = compare(); });
    const result = await pending;
    expect(result.perModel.map(r => r.model)).toEqual([allowed.model]);
    expect(result.failed.map(f => f.model)).toEqual([other.model]);
    expect(sentModels()[0]).toEqual([allowed.model, "medium"]);
    expect(sentModels().some(([model]) => model === other.model)).toBe(false);
    expect(m.member.mock.calls.every(c => c[0].where.userId === "owner")).toBe(true);
    // Membership and ownership are rechecked at each attempt that reached the transport.
    expect(m.member.mock.calls.length).toBeGreaterThanOrEqual(m.send.mock.calls.length);
    expect(m.run.mock.calls.filter(c => c[0].where.ownerUserId === "owner")).toHaveLength(m.member.mock.calls.length);
  });

  it("refuses every candidate once the run's ownership moves", async () => {
    let pending!: Promise<unknown>;
    await withRunOwnerActor("run-1", T, async () => {
      m.run.mockImplementation(async (q: { where: { ownerUserId?: string } }) => q.where.ownerUserId === "owner" ? null : ownedRun);
      pending = compare();
    });
    await expect(pending).rejects.toThrow(/candidate provider\(s\) failed/); // refused before the transport
    expect(m.send).not.toHaveBeenCalled();
  });

  it("binds the request member for an HTTP compare", async () => {
    const result = await withTeamActor({ tenantId: T, userId: "member", role: "ADMIN" }, "team", () => compare());
    expect(result.perModel.map(r => r.model)).toEqual([allowed.model]);
    expect(m.member.mock.calls.every(c => c[0].where.userId === "member")).toBe(true);
  });

  it("refuses unbound compare work and an ownerless run", async () => {
    await expect(compare()).rejects.toThrow(/candidate provider\(s\) failed/); // refused before the transport
    m.run.mockResolvedValue({ ...ownedRun, ownerUserId: null });
    await expect(withRunOwnerActor("run-1", T, () => compare())).rejects.toThrow(/candidate provider\(s\) failed/); // refused before the transport
    expect(m.send).not.toHaveBeenCalled();
    expect(m.member).not.toHaveBeenCalled();
  });

  it("changes nothing without a policy", async () => {
    vi.stubEnv("TEAM_MODEL_POLICIES", undefined);
    const result = await compare();
    expect(result.perModel.map(r => r.model).sort()).toEqual([other.model, allowed.model].sort());
    expect(m.member).not.toHaveBeenCalled();
    expect(m.run).not.toHaveBeenCalled();
  });
});

// The worker-token benchmark path runs with no tenant and no owner. (An admin-session
// benchmark runs under the admin's tenant: refused when that tenant has a rule, since no
// company actor is bound; untouched when it has none.)
describe("MAL-11 b tenantless benchmark call shape", () => {
  const bench = () => runAgentLoop({ systemPrompt: "bench", userMessage: "q", toolNames: [], model: allowed.model,
    aiConfigOverride: { ...allowed, apiKey: "synthetic" } });

  it("is refused once any team policy is configured and never reaches the transport", async () => {
    await expect(bench()).rejects.toThrow("Team model");
    expect(m.send).not.toHaveBeenCalled();
  });

  it("is unchanged without a policy", async () => {
    vi.stubEnv("TEAM_MODEL_POLICIES", undefined);
    await expect(bench()).resolves.toMatchObject({ finalContent: "answer" });
  });
});
