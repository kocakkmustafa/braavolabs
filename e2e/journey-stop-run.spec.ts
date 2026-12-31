import { expect, test } from "@playwright/test";
import { API } from "./helpers";
import { UI } from "./ports";
import {
  createAgent, createCompany, getRun, newPaidTenant, proxyBrowserApiToRealApi, startRun, waitForRun,
} from "./support/journey";
import { msg, snap, startOwnModel, type OwnModel } from "./support/web-journeys";

/** Journey J09 (one run): a person stops a running run on its screen; no further step asks the model. */
let model: OwnModel;
test.beforeAll(async () => { model = await startOwnModel("E2E-SLOW-STEP"); });
test.afterAll(async () => { await model.close(); });

test("stop: a running run stopped on screen starts no further step", async ({ request, context, page }, info) => {
  const t = await newPaidTenant(request);
  const set = await request.put(`${API}/settings/ai-config`, {
    headers: t.headers, data: { provider: "CUSTOM", model: "e2e-own-model", baseUrl: model.baseUrl },
  });
  expect(set.status()).toBe(200);
  const company = await createCompany(request, t);
  await createAgent(request, t, company.id, { name: "E2E Slow", role: "slow", systemPrompt: "You work.", tools: [] });
  const made = await request.post(`${API}/pipelines`, {
    headers: t.headers,
    data: {
      companyId: company.id, name: "E2E two steps", trigger: "MANUAL",
      steps: [{ name: "First", agentRole: "slow", order: 0 }, { name: "Second", agentRole: "slow", order: 1, dependsOn: ["First"] }],
    },
  });
  expect(made.ok(), await made.text()).toBe(true);
  const pipeline = (await made.json()) as { id: string };

  model.hold();
  const started = await startRun(request, t, pipeline.id);
  await expect.poll(() => model.calls.length, { timeout: 30_000 }).toBe(1);

  await proxyBrowserApiToRealApi(context, page, request, t.token);
  await page.goto(`${UI}/companies/${company.id}/runs/${started.id}`);
  const stop = page.getByRole("button", { name: msg("app.runDetail.hardStop"), exact: true });
  await expect(stop).toBeVisible();
  await snap(page, info, "1-running");
  await stop.click();
  await waitForRun(request, t, started.id, ["CANCELLED"]);
  await expect(stop).toHaveCount(0);
  // The model has not answered yet, and still no step shows as running on the page of the stopped run.
  await expect(page.getByText(msg("surface.states.running"), { exact: true })).toHaveCount(0);
  await snap(page, info, "2-stopped");

  // The held first answer arrives after the stop: the second step must not follow it.
  model.release();
  await page.waitForTimeout(4_000);
  expect(model.calls).toHaveLength(1);
  expect((await getRun(request, t, started.id)).status).toBe("CANCELLED");
});
