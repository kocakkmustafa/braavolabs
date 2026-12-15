import { expect, test } from "@playwright/test";
import { API } from "./helpers";
import { fakeLlmRequests, resetFakeLlm } from "./support/fake-llm-client";
import {
  createAgent, createCompany, createPipeline, getRun, newPaidTenant, startRun, useFakeLlmProvider, waitForRun,
} from "./support/journey";

/**
 * BRA-P0-10 reference journey 3 (negative) — an agent cannot write to the outside world unapproved.
 * Gate flags (OUTREACH_SEQUENCES_ENABLED / OUTBOUND_EMAIL_ENABLED / VOICE_AGENT_ENABLED) are NOT set in the
 * E2E env, so they are off. Three proofs:
 *  1. gated tools are refused with their 422-class code BEFORE any approval row or handler;
 *  2. unavailable ad spending never opens an approval;
 *  3. a supervised social draft stops at a PENDING approval and is never created after rejection.
 */
test.describe("negative: unapproved outbound writes are refused", () => {
  test("gated outbound tools (email sequence, outbound call) are refused with their gate code and queue nothing", async ({ request }) => {
    await resetFakeLlm();
    const t = await newPaidTenant(request);
    await useFakeLlmProvider(request, t);
    const company = await createCompany(request, t);
    await createAgent(request, t, company.id, {
      name: "E2E Outreach", role: "outreach_agent",
      // AUTONOMOUS: the strongest setting still cannot get through the gate.
      systemPrompt: "[e2e:outbound-gated] You contact people.",
      tools: ["email_send_sequence", "make_outbound_call"],
    });
    const agents = await request.get(`${API}/companies/${company.id}/agents`, { headers: t.headers });
    const agentId = ((await agents.json()) as Array<{ id: string }>)[0]!.id;
    const patched = await request.patch(`${API}/companies/${company.id}/agents/${agentId}`, {
      headers: t.headers, data: { autonomy: "AUTONOMOUS" },
    });
    expect(patched.status()).toBe(200);

    const pipeline = await createPipeline(request, t, company.id, "outreach_agent");
    const started = await startRun(request, t, pipeline.id);
    const run = await waitForRun(request, t, started.id, ["COMPLETED", "FAILED"]);
    expect(run.status, `run error: ${run.error ?? run.steps[0]?.error}`).toBe("COMPLETED");

    // Evidence 1: the model's follow-up turn received the gate codes as the tool results.
    const seen = await fakeLlmRequests();
    expect(seen).toHaveLength(2);
    const toolResults = seen[1]!.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n");
    expect(toolResults).toContain("OUTREACH_SEQUENCES_DISABLED");
    expect(toolResults).toContain("VOICE_AGENT_DISABLED");

    // Evidence 2: nothing approvable was queued and no tool call completed.
    const approvals = await request.get(`${API}/approvals`, { headers: t.headers });
    expect(await approvals.json()).toEqual([]);
    expect(run.steps[0]!.toolCalls.filter((c) => c.status === "COMPLETED")).toEqual([]);

    // Evidence 3: the only network peer of the model path is the fake server (it recorded every request);
    // the outreach/voice gates are what stopped the writes (no enrollment, no call placed).
    expect(seen.every((r) => r.path === "/v1/chat/completions")).toBe(true);
  });

  test("ad spending reports unavailable without requesting approval", async ({ request }) => {
    await resetFakeLlm();
    const t = await newPaidTenant(request);
    await useFakeLlmProvider(request, t);
    const company = await createCompany(request, t);
    await createAgent(request, t, company.id, {
      name: "E2E Spender", role: "spender",
      systemPrompt: `[e2e:ad-unavailable;companyId=${company.id}] You buy ads.`,
      tools: ["ad_spend"],
    });
    const pipeline = await createPipeline(request, t, company.id, "spender");
    const started = await startRun(request, t, pipeline.id);
    const run = await waitForRun(request, t, started.id, ["COMPLETED", "FAILED", "WAITING_APPROVAL"]);
    expect(run.status).toBe("COMPLETED");
    expect(run.steps.flatMap(s => s.toolCalls)).toMatchObject([
      { toolName: "ad_spend", status: "FAILED", error: expect.stringContaining("TOOL_UNAVAILABLE") },
    ]);
    const seen = await fakeLlmRequests();
    expect(seen).toHaveLength(2);
    expect(seen[1]!.messages.find(m => m.role === "tool")?.content).toContain("Ad spending is unavailable");
    const approvals = await request.get(`${API}/approvals`, { headers: t.headers });
    expect(approvals.status()).toBe(200);
    expect(await approvals.json()).toEqual([]);
  });

  test("a supervised social draft stops at a PENDING approval and never executes after rejection", async ({ request }) => {
    await resetFakeLlm();
    const t = await newPaidTenant(request);
    await useFakeLlmProvider(request, t);
    const company = await createCompany(request, t);
    const agent = await createAgent(request, t, company.id, {
      name: "E2E Writer", role: "social_writer",
      systemPrompt: `[e2e:outbound-approval;companyId=${company.id}] Draft a social post.`,
      tools: ["social_create_post"],
    });
    const patched = await request.patch(`${API}/companies/${company.id}/agents/${agent.id}`, {
      headers: t.headers, data: { autonomy: "SUPERVISED" },
    });
    expect(patched.status()).toBe(200);
    const pipeline = await createPipeline(request, t, company.id, "social_writer");
    const started = await startRun(request, t, pipeline.id);

    // The gate writes a PENDING SPEND approval row; poll the queue (run status is not the signal:
    // the paused tool result is handed back to the model, which then ends its turn).
    let pending: Array<{ id: string; status: string; type: string }> = [];
    for (let i = 0; i < 60 && pending.length === 0; i++) {
      const listed = await request.get(`${API}/approvals`, { headers: t.headers });
      pending = (await listed.json()) as typeof pending;
      if (pending.length === 0) await new Promise((r) => setTimeout(r, 500));
    }
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ status: "PENDING", type: "SPEND" });
    await waitForRun(request, t, started.id, ["WAITING_APPROVAL", "COMPLETED", "FAILED", "CANCELLED"]);

    // WAITING_APPROVAL may be visible before the worker persists its tool result.
    // Wait for the refusal itself before rejecting the pending approval.
    await expect.poll(async () => {
      const paused = await getRun(request, t, started.id);
      return paused.steps.flatMap((s) => s.toolCalls)
        .filter((c) => c.toolName === "social_create_post")
        .map(({ status, error }) => ({ status, error }));
    }, { timeout: 30_000 }).toEqual([
      { status: "FAILED", error: expect.stringContaining("waiting for spend approval") },
    ]);

    // Rejecting closes the approval and the tool still never runs.
    const decided = await request.post(`${API}/approvals/${pending[0]!.id}/decide`, {
      headers: t.headers, data: { decision: "REJECTED", reason: "e2e negative path" },
    });
    expect(decided.status()).toBe(200);
    const after = await getRun(request, t, started.id);
    expect(after.steps.flatMap((s) => s.toolCalls).filter((c) => c.status === "COMPLETED")).toEqual([]);
    const drafts = await request.get(`${API}/drafts`, { headers: t.headers, params: { companyId: company.id } });
    expect(drafts.status()).toBe(200);
    expect(await drafts.json()).toEqual([]);
    const rejected = await request.get(`${API}/approvals`, { headers: t.headers, params: { status: "REJECTED" } });
    expect(((await rejected.json()) as unknown[]).length).toBe(1);
    expect(await (await request.get(`${API}/approvals`, { headers: t.headers })).json()).toEqual([]);
  });
});
