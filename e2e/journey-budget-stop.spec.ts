import { expect, test } from "@playwright/test";
import { registerViaApi } from "./helpers";
import { UI } from "./ports";
import { upgradeTenantPlan } from "./support/journey";
import { startSecondApi, type SecondApi } from "./support/second-api";
import { msg, proxyVisitorToRealApi, signInBrowser, snap, sql, startOwnModel, type OwnModel } from "./support/web-journeys";

/**
 * Journey J10: a budget stops a paid call before it is sent.
 * Runs with PROVIDER_SPEND_CAP on, in this spec's own API. The "paid"
 * provider is a loopback model: the preload sends the cloud address there, and nothing leaves the machine.
 */
let server: SecondApi;
let model: OwnModel;
test.beforeAll(async () => {
  model = await startOwnModel("E2E-PAID-REPLY");
  server = await startSecondApi({
    PROVIDER_SPEND_CAP: "true",
    OFFLINE_MODE: "false",
    E2E_PAID_MODEL_ORIGIN: new URL(model.baseUrl).origin,
  });
});
test.afterAll(async () => {
  await server?.stop();
  await model?.close();
});

test("budget: a company with no money left sends no paid call, one with money does", async ({ request, context, page }, info) => {
  const { token } = await registerViaApi(request);
  const headers = { Authorization: `Bearer ${token}` };
  upgradeTenantPlan((JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { tenantId: string }).tenantId);
  const post = async <T>(path: string, data: unknown): Promise<T> => {
    const res = await request.post(`${server.api}${path}`, { headers, data });
    expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
    return (await res.json()) as T;
  };
  const set = await request.put(`${server.api}/settings/ai-config`, {
    headers, data: { provider: "OPENAI", model: "gpt-4o-mini", apiKey: "e2e-invented-key-not-a-real-one" },
  });
  expect(set.status(), await set.text()).toBe(200);

  async function runWithBudget(budget: number): Promise<{ companyId: string; runId: string; status: string }> {
    const companyId = (await post<{ id: string }>("/companies", {
      name: `E2E budget ${budget}`, slug: `e2e-budget-${budget}-${Date.now()}`, primitives: ["CONTENT"],
    })).id;
    // Test state only: the cap counts a paid call of an active company, and a company made over the API starts as a draft.
    sql(`UPDATE companies SET status = 'ACTIVE' WHERE id = '${companyId}'`);
    const limited = await request.patch(`${server.api}/companies/${companyId}/budget`, { headers, data: { monthlyBudgetUsd: budget } });
    expect(limited.status(), await limited.text()).toBe(200);
    await post(`/companies/${companyId}/agents`, { name: "E2E Payer", role: "payer", systemPrompt: "You answer.", tools: [] });
    const pipeline = await post<{ id: string }>("/pipelines", {
      companyId, name: "E2E paid", trigger: "MANUAL", steps: [{ name: "Answer", agentRole: "payer", order: 0 }],
    });
    const runId = (await post<{ id: string }>(`/pipelines/${pipeline.id}/run`, { input: {} })).id;
    const status = async () => ((await (await request.get(`${server.api}/runs/${runId}`, { headers })).json()) as { status: string }).status;
    await expect.poll(status, { timeout: 45_000 }).not.toMatch(/PENDING|RUNNING/);
    return { companyId, runId, status: await status() };
  }

  const refused = await runWithBudget(0);
  expect(refused.status).not.toBe("COMPLETED");
  expect(model.calls).toHaveLength(0);

  await signInBrowser(context, token);
  await proxyVisitorToRealApi(context, page, request, server.origin);
  await page.goto(`${UI}/companies/${refused.companyId}/runs/${refused.runId}`);
  await expect(page.getByText(msg("app.runCost.limitReached")).first()).toBeVisible();
  await snap(page, info, "1-refused");

  // The same work with money left does reach the provider: the zero above is the budget's doing.
  const allowed = await runWithBudget(100);
  expect(allowed.status).toBe("COMPLETED");
  expect(model.calls).toHaveLength(1);
  await page.goto(`${UI}/companies/${allowed.companyId}/runs/${allowed.runId}`);
  await expect(page.getByText("E2E-PAID-REPLY").first()).toBeVisible();
  await snap(page, info, "2-with-money");
});
