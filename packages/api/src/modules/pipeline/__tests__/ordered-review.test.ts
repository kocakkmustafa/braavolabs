import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("../../../lib/db", () => ({ prisma: {} }));
vi.mock("../../../services/push", () => ({}));
vi.mock("../../run/transition", () => ({}));
import { planSteps, reviewHash, type ReviewContent } from "../ordered-review";
import { requireSignedModels } from "../ordered-review-content";
import { runReviewedGroup } from "../ordered-review-group";
import { buildStepAction, requireStepApproval, stepRequiresApproval } from "../step-approval";

it("never routes named or malformed selections through generic or owner-only approval", async () => {
  for (const orderedApprovers of [null, false, [], ["reviewer"]]) {
    const config = { orderedApprovers };
    const input = { tenantId: "t", runId: "r", stepIndex: 0, stepName: "check", agentRole: "writer", config };
    expect(stepRequiresApproval(config)).toBe(true);
    expect(() => buildStepAction(input)).toThrow("Ordered review required");
    await expect(requireStepApproval(input)).resolves.toMatchObject({ proceed: false, reason: "gate_unavailable" });
  }
});

it("covers every part of what the step works with, and no digest in it can be recomputed from outside", () => {
  vi.stubEnv("JWT_SECRET", randomUUID());
  const content: ReviewContent = {
    plan: [{ name: "a", agentRole: "r", order: 0 }],
    agent: { id: "g", name: "G", role: "r", systemPrompt: "s", tools: [], model: "m", maxTokens: 1, autonomy: "LOW", modelMode: null, modelModeConfig: null },
    attempt: 1, received: { input: { text: "in" }, memory: { k: "v" }, companyName: "Acme", memberInput: false },
    models: { mode: null, autoSelection: false, localEngine: false, ownerKeys: null, providers: [] },
    connectors: [{ name: "mcp_a", title: "A", profile: null, description: "d", server: "https://a.example.invalid", parameters: null, digest: "1" }] };
  const { received, models, agent } = content;
  const other: Partial<ReviewContent>[] = [
    { plan: [{ name: "b", agentRole: "r", order: 0 }] }, { agent: { ...agent, systemPrompt: "t" } }, { attempt: 2 },
    { received: { ...received, input: { text: "in!" } } }, { received: { ...received, memory: { k: "w" } } }, { received: { ...received, memory: {} } },
    { received: { ...received, companyName: "Other" } }, { received: { ...received, memberInput: true } },
    { models: { ...models, autoSelection: true } }, { models: { ...models, ownerKeys: ["OPENAI"] } },
    { connectors: [] }, { connectors: [{ ...content.connectors[0], digest: "2" }] }];
  const hashes = [content, ...other.map(o => ({ ...content, ...o }))].map(reviewHash);
  expect(new Set(hashes).size).toBe(hashes.length);
  expect(reviewHash(structuredClone(content))).toBe(hashes[0]);

  // The hidden text of a computer effect is short: whoever knows everything else must not be able to try it out.
  try {
    process.env.JWT_SECRET = randomUUID();
    expect(reviewHash(content)).not.toBe(hashes[0]);
    delete process.env.JWT_SECRET;
    expect(() => reviewHash(content)).toThrow("Ordered review unavailable");
  } finally { vi.unstubAllEnvs(); }
});

it("reads every plan the pipeline routes can save", () => {
  const plan = [{ name: "n".repeat(300), agentRole: "r".repeat(300), order: 1.5 }, { name: "", agentRole: "r", order: 1 }];
  expect(planSteps(plan).map(s => s.order)).toEqual([1, 1.5]);
});

it("takes the key of the person who answers only for a provider that was signed", () => {
  const signed = (ownerKeys: string[] | null) => ({ mode: null, autoSelection: false, localEngine: false, providers: [], ownerKeys });
  const serve = (ownerKeys: string[] | null, provider: string) => () => requireSignedModels(signed(ownerKeys), { chain: [], member: { provider } });
  expect(serve(["OPENAI"], "OPENAI")).not.toThrow();
  for (const keys of [["OPENAI"], [], null]) expect(serve(keys, "ANTHROPIC")).toThrow("model settings changed");
});

it("starts no reviewed step of a group once another step of it has failed or stopped", async () => {
  const group = [{ name: "a", agentRole: "r", order: 1, config: { orderedApprovers: ["u"] } }, { name: "b", agentRole: "r", order: 1 }] as Parameters<typeof runReviewedGroup>[0];
  for (const status of ["FAILED", "INTERRUPTED", "COMPLETED"] as const) {
    const started: string[] = [];
    const results = await runReviewedGroup(group, async step => {
      started.push(step.name);
      return { stepId: step.name, status: step.name === "b" ? status : "COMPLETED", reasoning: "why", output: null, costUsd: 0, toolCallIds: [] };
    }, new Map());
    expect(started).toEqual(status === "COMPLETED" ? ["b", "a"] : ["b"]);
    expect(results[0]).toMatchObject({ status: "fulfilled", value: { status } });
  }
});
