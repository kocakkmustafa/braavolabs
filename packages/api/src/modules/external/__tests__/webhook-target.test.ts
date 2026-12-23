import { afterEach, beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), audit: vi.fn(),
  create: vi.fn(), fetch: vi.fn(), notify: vi.fn(), event: vi.fn(),
}));
vi.mock("../../../lib/db", () => {
  const db = {
    company: { findMany: async () => [] }, externalConnection: m, activityLog: { create: m.audit }, approval: { create: m.create },
    run: { findFirst: async () => ({ status: "RUNNING" }), updateMany: async () => ({ count: 1 }) },
  };
  return { prisma: db, tenantTx: (fn: (tx: unknown) => unknown) => fn(db) };
});
vi.mock("../../../middleware/auth", () => ({ authMiddleware: vi.fn() }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: m.notify }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: m.event }));
vi.mock("../../../lib/ssrf", async (original) => ({
  ...(await original<typeof import("../../../lib/ssrf")>()),
  assertSafeExternalUrl: vi.fn(), safeExternalFetch: m.fetch,
}));

import { executeTool, guardUngovernedTenantScope } from "../../agent/tool-executor";
import { getTool } from "../../agent/registry";
import { deriveApprovalDetails } from "../../approval/details";
import { auditToolInput } from "../../memory/capture-log";
import { externalRouter } from "../router";
import { listExternalWorkflows, runControlAction } from "../control";
import { controlInput, pollCredential, webhookId } from "../webhook";

const url = "https://hooks.example.invalid/private-path?token=private-query";
const conn = { platform: "GENERIC", tenantId: "tenantA", id: "conn1", label: url,
  baseUrl: "https://feed.example.invalid", enabled: true, encryptedCredentials: "poll-key-cipher" };
const ctx = { tenantId: conn.tenantId, companyId: "company", runId: "run", runStepId: "step" };
const route = (path: string) => (externalRouter as any).stack.find((l: any) => l.route?.path === path).route.stack.at(-1).handle;
async function invoke(body: unknown, role = "ADMIN", path = "/:id/webhook") {
  let value: any;
  await route(path)({ auth: { tenantId: conn.tenantId, userId: "user", role }, params: { id: conn.id }, body },
    { json: (result: unknown) => { value = result; } }, (err: unknown) => { value = err; });
  return value;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ENCRYPTION_KEY", "local-only-fixture".repeat(3));
  m.findFirst.mockResolvedValue(conn);
  m.create.mockResolvedValue({ id: "approval" });
  m.notify.mockResolvedValue(undefined);
  m.updateMany.mockResolvedValue({ count: 1 });
  m.fetch.mockResolvedValue({ ok: true });
});
afterEach(() => vi.unstubAllEnvs());

it.each(["GENERIC", "ZAPIER"])("binds, discovers, approves and dispatches only the %s handle", async (platform) => {
  m.findFirst.mockResolvedValue({ ...conn, platform });
  const binding = await invoke({ webhookUrl: url });
  expect(binding.targetId).toMatch(/^wh_[a-f0-9]{16}_[a-f0-9]{16}$/);
  expect(m.updateMany.mock.calls[0][0].where).toMatchObject({ tenantId: conn.tenantId, id: conn.id });
  const row = { ...conn, platform, ...m.updateMany.mock.calls[0][0].data };
  expect(pollCredential(row.encryptedCredentials)).toBe(conn.encryptedCredentials);
  m.findFirst.mockResolvedValue(row);
  m.findMany.mockResolvedValue([row, conn]);
  const list = getTool("list_webhook_targets")!;
  const pairs = await list.handler({ tenantId: conn.tenantId });
  expect(pairs).toEqual([{ ...binding, platform }]);
  expect(m.findMany.mock.calls[0][0].where.tenantId).toBe(conn.tenantId);
  expect(await listExternalWorkflows(row)).toMatchObject([{ id: binding.targetId }]);
  const action = { ...binding, action: "TRIGGER" };
  expect((await executeTool("external_control", action, ctx)).status).toBe("PENDING_APPROVAL");
  const meta = m.create.mock.calls[0][0].data.metadata;
  expect(deriveApprovalDetails("EXTERNAL_CONTROL", meta).dataTransferStructured).toMatchObject(action);
  expect(m.fetch).not.toHaveBeenCalled();
  const args = { conn: row, actor: "user", type: meta.action, targetId: meta.targetId };
  const result = await runControlAction(args);
  expect(String(m.fetch.mock.calls[0][0])).toBe(url);
  expect(m.fetch.mock.calls[0][1].headers).toEqual({ "Content-Type": "application/json" });
  m.fetch.mockRejectedValueOnce(new Error(url));
  await expect(runControlAction(args)).rejects.toMatchObject({
    message: "No clear answer from the platform for TRIGGER (Webhook unavailable). It may have run; check the platform before trying again" });
  for (const change of [{ enabled: false }, { tenantId: "other" }, { id: "other" }]) {
    await expect(runControlAction({ ...args, conn: { ...row, ...change } })).rejects.toThrow("Invalid control target");
  }
  const copied = { ...row, tenantId: "other" };
  await expect(runControlAction({ ...args, conn: copied, targetId: webhookId(copied)! })).rejects.toThrow("Webhook unavailable");
  for (const webhookUrl of [url, null]) {
    await invoke({ webhookUrl });
    const updated = { ...row, ...m.updateMany.mock.calls.at(-1)![0].data };
    await expect(runControlAction({ ...args, conn: updated })).rejects.toThrow("Invalid control target");
  }
  expect(m.fetch).toHaveBeenCalledTimes(2);
  expect(JSON.stringify([binding, pairs, result, ...[m.create, m.event, m.notify, m.audit, m.updateMany].map(f => f.mock.calls)]))
    .not.toMatch(/private-path|private-query/);
});

it("rejects URL inputs before replay, audit, approval and dispatch", async () => {
  const input = { connectionId: conn.id, action: "TRIGGER", targetId: url };
  for (const name of ["external_control", "list_webhook_targets"]) {
    expect(controlInput(name, input)).toEqual({});
    expect(auditToolInput(name, input)).toEqual({ redacted: true });
  }
  expect(await guardUngovernedTenantScope(getTool("list_webhook_targets"), { tenantId: "other" }, "list_webhook_targets")).toBeTruthy();
  for (const targetId of [url, "wh_forged"]) {
    expect((await executeTool("external_control", { ...input, targetId }, ctx)).status).toBe("FAILED");
    await expect(runControlAction({ conn, type: "TRIGGER", actor: "user", targetId })).rejects.toThrow("Invalid control target");
  }
  expect(m.create).not.toHaveBeenCalled();
  expect(m.fetch).not.toHaveBeenCalled();
  expect(m.audit).not.toHaveBeenCalled();
});

it("restricts registration and direct invocation and fails closed on a stale write", async () => {
  expect(await invoke({ webhookUrl: url }, "MEMBER")).toMatchObject({ statusCode: 403 });
  expect(await invoke({}, "MEMBER", "/:id/control")).toMatchObject({ statusCode: 403 });
  for (const webhookUrl of [conn.baseUrl, "http://example.invalid", "https://user:pass@example.invalid"]) {
    expect(await invoke({ webhookUrl })).toMatchObject({ statusCode: 400 });
  }
  expect(m.updateMany).not.toHaveBeenCalled();
  m.updateMany.mockResolvedValue({ count: 0 });
  expect(await invoke({ webhookUrl: url })).toMatchObject({ statusCode: 409 });
  expect(m.audit).not.toHaveBeenCalled();
});
