import { expect, test } from "@playwright/test";
import { API } from "./helpers";
import { UI } from "./ports";
import {
  createAgent, createCompany, createPipeline, newPaidTenant, proxyBrowserApiToRealApi, startRun, waitForRun,
} from "./support/journey";
import { msg, snap, startOwnModel, type OwnModel } from "./support/web-journeys";

/** Journey J05: a person enters their own model key on the settings screen and gets a first result. */
let model: OwnModel;
test.beforeAll(async () => { model = await startOwnModel("E2E-OWN-KEY-RESULT"); });
test.afterAll(async () => { await model.close(); });

test("own model key: entered on screen, tried there, and a first run answers with it", async ({ request, context, page }, info) => {
  const t = await newPaidTenant(request);
  const key = "e2e-invented-key-not-a-real-one";
  await proxyBrowserApiToRealApi(context, page, request, t.token);
  await page.goto(`${UI}/settings?tab=ai_provider`);

  await page.getByRole("button", { name: msg("runtime.providerCustom") }).click();
  await page.getByPlaceholder("model-name").fill("e2e-own-model");
  await page.getByPlaceholder("https://your-endpoint/v1").fill(model.baseUrl);
  await page.locator("input[type=password]").fill(key);
  await page.getByRole("button", { name: msg("app.settings.aiSaveButton"), exact: true }).click();
  await expect(page.getByText(msg("app.settings.aiSavedToast"), { exact: true })).toBeVisible();
  await expect(page.locator("input[type=password]")).toHaveValue("");

  await page.getByTestId("ai-test-connection").click();
  await expect(page.getByText("E2E-OWN-KEY-RESULT")).toBeVisible();
  await snap(page, info, "1-key-saved-and-tried");
  expect(model.calls).toHaveLength(1);
  expect(model.calls[0]).toMatchObject({ authorization: `Bearer ${key}`, model: "e2e-own-model" });

  // The stored key is never handed back to the screen.
  const config = await request.get(`${API}/settings/ai-config`, { headers: t.headers });
  expect(await config.text()).not.toContain(key);

  const company = await createCompany(request, t);
  await createAgent(request, t, company.id, { name: "E2E Helper", role: "helper", systemPrompt: "You help.", tools: [] });
  const pipeline = await createPipeline(request, t, company.id, "helper");
  const started = await startRun(request, t, pipeline.id);
  const run = await waitForRun(request, t, started.id, ["COMPLETED", "FAILED"]);
  expect(run.status, `run error: ${run.error ?? run.steps[0]?.error}`).toBe("COMPLETED");
  expect(model.calls.at(-1)).toMatchObject({ authorization: `Bearer ${key}` });

  await page.goto(`${UI}/runs/${started.id}`);
  await expect(page.getByText("E2E-OWN-KEY-RESULT").first()).toBeVisible();
  await snap(page, info, "2-first-result");
});
