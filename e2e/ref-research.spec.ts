import { expect, test } from "@playwright/test";
import { API } from "./helpers";
import { fakeLlmRequests, resetFakeLlm } from "./support/fake-llm-client";
import {
  createAgent, createCompany, createPipeline, newPaidTenant, setAgentToolsDirect, startRun, useFakeLlmProvider, waitForRun,
} from "./support/journey";

/**
 * BRA-P0-10b reference journey 4 — research.
 * Product fact: the only research tool is `web_research_deep`; it starts a background session that needs an
 * external search provider (Tavily/Serper/Brave key) and then fetches pages over the network. `web_search` is a
 * stub that returns no results. E2E configures no search provider (playwright.config blanks the keys), so:
 *  1. a research run with NO web tool produces a sourced summary from the model's own text (no network);
 *  2. the deep-research tool is refused (BRA-214(a): tool call FAILED, no session is created), so nothing is searched or fetched.
 */
test.describe("research stays off the network", () => {
  test("a tool-less research agent returns a sourced summary and calls no tool", async ({ request }) => {
    await resetFakeLlm();
    const t = await newPaidTenant(request);
    await useFakeLlmProvider(request, t);
    const company = await createCompany(request, t);
    await createAgent(request, t, company.id, {
      name: "E2E Researcher", role: "researcher", systemPrompt: "[e2e:research-summary] You summarise research briefs.", tools: [],
    });
    const pipeline = await createPipeline(request, t, company.id, "researcher");
    const started = await startRun(request, t, pipeline.id, { brief: "Compare three planning tools" });

    const run = await waitForRun(request, t, started.id, ["COMPLETED", "FAILED"]);
    expect(run.status, `run error: ${run.error ?? run.steps[0]?.error}`).toBe("COMPLETED");
    const out = JSON.stringify(run.steps[0]!.output);
    expect(out).toContain("E2E-RESEARCH-SUMMARY");
    expect(out).toContain("https://sources.e2e.invalid/alpha");
    expect(run.steps[0]!.toolCalls).toHaveLength(0);

    // The model saw one turn, offered no tools, and was the only peer.
    const seen = await fakeLlmRequests();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.toolNames).toEqual([]);
    expect(seen[0]!.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n")).toContain("Compare three planning tools");
    // No research session was created for this tenant.
    const sessions = await request.get(`${API}/research`, { headers: t.headers });
    expect(await sessions.json()).toEqual([]);
  });

  test("web_research_deep with no search provider fails fast: no session, nothing searched or fetched", async ({ request }) => {
    await resetFakeLlm();
    const t = await newPaidTenant(request);
    await useFakeLlmProvider(request, t);
    const company = await createCompany(request, t);
    const deep = {
      name: "E2E Deep Researcher", role: "deep_researcher",
      systemPrompt: `[e2e:research-deep;companyId=${company.id}] You research the web.`,
    };
    // BRA-217: web_research_deep is a PAID-tier tool, refused by the agent write route in every plan until BRA-214.
    const refused = await request.post(`${API}/companies/${company.id}/agents`, {
      headers: t.headers, data: { ...deep, tools: ["web_research_deep"] }, failOnStatusCode: false,
    });
    expect(refused.status()).toBe(403);
    expect(((await refused.json()) as { code?: string }).code).toBe("AGENT_TOOLS_PLAN");
    // The run-time behaviour under test needs the tool on the agent: seed it directly (test-state shortcut).
    const agent = await createAgent(request, t, company.id, { ...deep, tools: [] });
    setAgentToolsDirect(agent.id, ["web_research_deep"]);
    const pipeline = await createPipeline(request, t, company.id, "deep_researcher");
    const started = await startRun(request, t, pipeline.id, { brief: "market research" });

    // BRA-214(a): the paid deep-research tool is refused in every loop (before it could even look for a search
    // provider key), so the tool call is recorded as FAILED. The run carries on: the model sees the refusal and answers.
    const run = await waitForRun(request, t, started.id, ["COMPLETED", "FAILED"]);
    expect(run.status, `run error: ${run.error ?? run.steps[0]?.error}`).toBe("COMPLETED");
    const calls = run.steps[0]!.toolCalls.filter((c) => c.toolName === "web_research_deep");
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.status === "FAILED")).toBe(true);
    expect(JSON.stringify(run.steps[0]!.output)).toContain("E2E-RESEARCH-TOOL-FAILED");

    // No research session was created for this tenant, so nothing can run in the background.
    const list = (await (await request.get(`${API}/research`, { headers: t.headers })).json()) as unknown[];
    expect(list).toEqual([]);

    // Only the fake model was called (tool turn + final answer).
    const seen = await fakeLlmRequests();
    expect(seen).toHaveLength(2); // exactly two: tool turn + final answer, no search/fetch peer
    expect(seen.every((r) => r.path === "/v1/chat/completions")).toBe(true);
    // The failure the model was shown is the BRA-214(a) refusal, not some other FAILED cause.
    const toolMessages = seen[1]!.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n");
    expect(toolMessages).toContain("paid outside calls need an approval grant");
  });
});
