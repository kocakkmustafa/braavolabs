import { expect, test } from "@playwright/test";
import { registerViaApi } from "./helpers";
import { UI } from "./ports";
import { upgradeTenantPlan } from "./support/journey";
import { startSecondApi, type SecondApi } from "./support/second-api";
import { msg, proxyVisitorToRealApi, signInBrowser, snap, startOwnModel, type OwnModel } from "./support/web-journeys";

/**
 * Journey J06: an agent asks, the person says yes on the approvals screen, the action happens once.
 * Runs with EXACT_ACTION_APPROVAL on, in this spec's own API.
 */
let server: SecondApi;
let model: OwnModel;
let companyId = "";
test.beforeAll(async () => {
  server = await startSecondApi({ EXACT_ACTION_APPROVAL: "true" });
  // Asks for the post once; after any tool result it only answers.
  model = await startOwnModel((messages) => messages.some((m) => m.role === "tool")
    ? "E2E-DONE"
    : { tool: "social_create_post", args: { companyId, platform: "linkedin", content: "E2E supervised draft" } });
});
test.afterAll(async () => {
  await server?.stop();
  await model?.close();
});

test("approval: yes on screen lets the asked action happen exactly once", async ({ request, context, page }, info) => {
  const { token } = await registerViaApi(request);
  const headers = { Authorization: `Bearer ${token}` };
  upgradeTenantPlan((JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { tenantId: string }).tenantId);
  const post = async <T>(path: string, data: unknown): Promise<T> => {
    const res = await request.post(`${server.api}${path}`, { headers, data });
    expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
    return (await res.json()) as T;
  };
  const get = async <T>(path: string): Promise<T> => (await (await request.get(`${server.api}${path}`, { headers })).json()) as T;

  const set = await request.put(`${server.api}/settings/ai-config`, {
    headers, data: { provider: "CUSTOM", model: "e2e-own-model", baseUrl: model.baseUrl },
  });
  expect(set.status()).toBe(200);
  companyId = (await post<{ id: string }>("/companies", { name: "E2E approvals", slug: `e2e-ok-${Date.now()}`, primitives: ["CONTENT"] })).id;
  const agent = await post<{ id: string }>(`/companies/${companyId}/agents`, {
    name: "E2E Writer", role: "social_writer", systemPrompt: "Draft a social post.", tools: ["social_create_post"],
  });
  const patched = await request.patch(`${server.api}/companies/${companyId}/agents/${agent.id}`, { headers, data: { autonomy: "SUPERVISED" } });
  expect(patched.status()).toBe(200);
  const pipeline = await post<{ id: string }>("/pipelines", {
    companyId, name: "E2E post", trigger: "MANUAL", steps: [{ name: "Write", agentRole: "social_writer", order: 0 }],
  });
  const run = await post<{ id: string }>(`/pipelines/${pipeline.id}/run`, { input: {} });

  const status = async () => (await get<{ status: string }>(`/runs/${run.id}`)).status;
  const drafts = async () => (await get<unknown[]>(`/drafts?companyId=${companyId}`)).length;
  await expect.poll(status, { timeout: 30_000 }).toBe("WAITING_APPROVAL");
  expect(await drafts()).toBe(0);
  const [pending] = await get<Array<{ id: string }>>("/approvals");

  await signInBrowser(context, token);
  await proxyVisitorToRealApi(context, page, request, server.origin);
  await page.goto(`${UI}/approvals`);
  const approve = page.getByRole("button", { name: msg("app.approvals.approve") });
  await expect(approve).toHaveCount(1);
  await snap(page, info, "1-asked");
  await approve.click();

  await expect.poll(drafts, { timeout: 45_000 }).toBe(1);
  await expect.poll(status, { timeout: 30_000 }).toBe("COMPLETED");
  await expect(approve).toHaveCount(0);
  await snap(page, info, "2-approved");

  // A second yes on the same question does nothing more.
  await request.post(`${server.api}/approvals/${pending!.id}/decide`, { headers, data: { decision: "APPROVED" }, failOnStatusCode: false });
  await page.reload();
  await expect(approve).toHaveCount(0);
  await page.waitForTimeout(3_000);
  expect(await drafts()).toBe(1);
});
