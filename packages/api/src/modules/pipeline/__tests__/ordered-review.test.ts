import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../../../lib/db", () => ({ prisma: {} }));
vi.mock("../../../services/push", () => ({}));
vi.mock("../../run/transition", () => ({}));
import { canonicalize } from "../../approval/exact-action";
import { planHash, planSteps, reviewHash, reviewHashV3, signedText, signedTextOf, type ReviewContent } from "../ordered-review";
import { digest, requireSignedModels } from "../ordered-review-content";
import { runReviewedGroup } from "../ordered-review-group";
import { reviewCard } from "../ordered-review-view";
import { buildStepAction, requireStepApproval, stepRequiresApproval } from "../step-approval";
import vector from "./ordered-review-v4.json";

afterEach(() => { vi.unstubAllEnvs(); });

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const typed = "words nobody may read";
const effect = { kind: "computer.effect", v: 2, approvalId: null, actionHash: null, app: "com.example.app", op: "type", x: null, y: null, value: typed, pngSha256: null };
/** One of everything: an earlier step, open and hidden values, a provider and a connector with an address that says more than the card. */
const full: ReviewContent = {
  runId: "run-1", stepIndex: 1, attempt: 1,
  plan: [{ name: "draft", agentRole: "writer", order: 0, writeMemoryKey: "facts" },
    { name: "publish", agentRole: "writer", order: 1, config: { tone: "açık", orderedApprovers: ["user-2"] }, readMemoryKeys: ["facts", "typed"] }],
  agent: { id: "agent-1", name: "Writer", role: "writer", systemPrompt: "Write \"plainly\".\n", tools: ["mcp_notes_send"], model: "m", maxTokens: 4096, autonomy: "LOW", modelMode: null, modelModeConfig: null, reasoningEffort: null },
  received: { input: { content: "The draft", n: 1.5 }, memory: { facts: "x".repeat(20_001), typed: effect }, companyName: "Acme", memberInput: false },
  models: { mode: null, autoSelection: false, localEngine: false, ownerKeys: ["OPENAI"],
    providers: [{ provider: "CUSTOM", model: "local", endpoint: "https://ai.example.invalid", endpointDigest: sha("https://ai.example.invalid/hidden-path") }, { provider: "OPENAI", model: "m", endpoint: null, endpointDigest: null }] },
  connectors: [{ name: "mcp_notes_send", title: "Notes", profile: "sales", description: "Sends a note", server: "https://mcp.example.invalid", parameters: { type: "object", properties: {} }, digest: sha("the whole connector") }] };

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
    runId: "r", stepIndex: 0, plan: [{ name: "a", agentRole: "r", order: 0 }],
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
  // Both: a review that was issued before version 4 is still held to its own hash.
  for (const hash of [reviewHash, reviewHashV3]) {
    vi.stubEnv("JWT_SECRET", randomUUID());
    const hashes = [content, ...other.map(o => ({ ...content, ...o }))].map(hash);
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(hash(structuredClone(content))).toBe(hashes[0]);

    // The hidden text of a computer effect is short: whoever knows everything else must not be able to try it out.
    vi.stubEnv("JWT_SECRET", randomUUID());
    expect(hash(content)).not.toBe(hashes[0]);
    vi.stubEnv("JWT_SECRET", undefined);
    expect(() => hash(content)).toThrow("Ordered review unavailable");
  }
});

it("brings the text its hash is made of, and every part of it that the card shows can be compared", async () => {
  vi.stubEnv("JWT_SECRET", "k".repeat(64));
  const row = { stepIndex: 1, memberships: ["m-1", "m-2"], position: 0, closed: false, decisions: [] };
  const tx = { companyMember: { findMany: async () => ["1", "2"].map(n => ({ id: `m-${n}`, userId: `user-${n}`, user: { name: `Person ${n}`, email: "" } })) } };
  const card = JSON.parse(JSON.stringify(await reviewCard(tx as never, "tenant-1", full.runId, row, full)));
  const actionHash = reviewHash(full);
  const { version, text } = signedTextOf(full, actionHash)!;
  expect(version).toBe(4);
  // All a phone needs: the prefix and the text.
  expect(sha("ordered-review.v4\n" + text)).toBe(actionHash);
  const said = JSON.parse(text);
  expect(canonicalize(said)).toBe(text);

  const named = (s: { redacted: boolean; sha256: string | null; text: string }) =>
    s.redacted ? { hmac: expect.stringMatching(/^[a-f0-9]{64}$/), shown: { sha256: digest(JSON.parse(s.text)) } } : { sha256: s.sha256 };
  expect(said).toEqual({
    runId: card.runId, stepIndex: card.stepIndex, attempt: card.attempt, planHash: planHash(full.plan), step: card.step, agent: card.agent,
    companyName: card.companyName, memberInput: false, inputFrom: card.inputFrom, input: named(card.input),
    memory: card.memory.map((m: any) => ({ key: m.key, ...named(m) })),
    models: { ...card.models, providers: card.models.providers.map((p: any) => ({ ...p, address: p.endpoint === null ? null : { hmac: expect.any(String) } })) },
    connectors: card.connectors.map((c: any) => ({ ...c, parameters: named(c.parameters), source: { hmac: expect.any(String) } })) });
  expect(card.memory.map((m: any) => [m.key, m.cut, m.redacted])).toEqual([["facts", true, false], ["typed", false, true]]);
  expect(card).toMatchObject({ inputFrom: ["draft"], connectors: [{ title: "Notes / sales" }] });

  // The phone's tests carry the same file (docs/ordered-review.md). A change here is a new version.
  expect({ actionHash, card: { ...card, signedText: { version, text } } }).toEqual(vector);

  // Fixed: reviews that wait on the day of a deploy keep this hash.
  expect(reviewHashV3(full)).toBe("ca6891635379a3965062aa9bb51b29a51b6b89df3a8b754fc1acf8e009fb904a");
  // Not the text of this hash: none is brought, for example with a review from before version 4.
  expect(signedTextOf(full, reviewHashV3(full))).toBeNull();
  expect(signedTextOf({ ...full, attempt: 2 }, actionHash)).toBeNull();
});

it("says nothing in the signed text that the card hides, and gives no way to try a guess", () => {
  vi.stubEnv("JWT_SECRET", randomUUID());
  const text = signedText(full);
  // Neither the values nor a digest that somebody else could compute.
  for (const hidden of [typed, digest(effect), digest(typed), sha(typed), "hidden-path", full.models.providers[0].endpointDigest!, full.connectors[0].digest]) {
    expect(text).not.toContain(hidden);
  }
  const hmacs = (content: ReviewContent) => signedText(content).match(/(?<="hmac":")[a-f0-9]{64}/g)!;
  expect(hmacs(full)).toHaveLength(3); // the typed words, the address, the connector
  // The same hidden values in another run, step, attempt or place: a guess that somebody has reviewed there tells nothing here.
  const both = { ...full, received: { ...full.received, input: effect, memory: { a: effect, b: effect } },
    models: { ...full.models, providers: [full.models.providers[0], full.models.providers[0]] }, connectors: [full.connectors[0], full.connectors[0]] };
  const all = [both, { ...both, runId: "run-2" }, { ...both, stepIndex: 0 }, { ...both, attempt: 2 }].flatMap(hmacs);
  expect(all).toHaveLength(4 * 7);
  expect(new Set(all).size).toBe(all.length);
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
