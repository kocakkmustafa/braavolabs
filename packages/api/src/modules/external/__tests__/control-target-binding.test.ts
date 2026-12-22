import { beforeEach, expect, it, vi } from "vitest";

// AJS-12 (BRA-490): a workflow called as a tool is verified against the acting company's connection and that
// connection's own target, and the approval stores a digest of what was verified, never the credential.
const m = vi.hoisted(() => ({ findFirst: vi.fn(), create: vi.fn(), audit: vi.fn() }));
vi.mock("../../../lib/db", () => {
  const db = {
    company: { findMany: async () => [] }, externalConnection: { findFirst: m.findFirst }, activityLog: { create: m.audit },
    approval: { create: m.create },
    run: { findFirst: async () => ({ status: "RUNNING" }), updateMany: async () => ({ count: 1 }) },
  };
  return { prisma: db, tenantTx: (fn: (tx: unknown) => unknown) => fn(db) };
});
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));

import { executeTool } from "../../agent/tool-executor";
import { allowedTarget, boundTarget, controlBinding, webhookId } from "../webhook";

const make = { id: "conn1", tenantId: "tenantA", companyId: null as string | null, platform: "MAKE", label: "Make",
  enabled: true, baseUrl: "https://eu1.make.com/1/scenarios/42/logs", encryptedCredentials: "v1:secret-cipher", updatedAt: new Date(0) };
const ctx = { tenantId: "tenantA", companyId: "companyA", runId: "run", runStepId: "step" };

beforeEach(() => {
  vi.clearAllMocks();
  m.findFirst.mockResolvedValue(make);
  m.create.mockImplementation(async ({ data }: { data: { metadata: unknown } }) => ({ id: "approval", ...data }));
});

it("Make targets only the connection's own scenario", () => {
  expect(allowedTarget(make, "TRIGGER", "42")).toBe(true);
  for (const target of ["43", "420", "4", "wh_x"]) expect(allowedTarget(make, "TRIGGER", target)).toBe(false);
  for (const baseUrl of [undefined, "", "not a url", "https://eu1.make.com/1/organization/7"]) {
    expect(allowedTarget({ ...make, baseUrl }, "TRIGGER", "42")).toBe(false);
  }
  // n8n is still any well-formed id (its own run authority binds the rest); webhooks only their handle.
  expect(allowedTarget({ ...make, platform: "N8N" }, "PAUSE", "43")).toBe(true);
  expect(allowedTarget({ ...make, platform: "GENERIC" }, "TRIGGER", "42")).toBe(false);
});

it("loads the connection in the acting company's scope and stores the binding, not the key", async () => {
  const result = await executeTool("external_control", { connectionId: "conn1", action: "TRIGGER", targetId: "42" }, ctx as never);
  expect(result.status).toBe("PENDING_APPROVAL");
  expect(m.findFirst.mock.calls.at(-1)![0].where).toEqual({
    id: "conn1", tenantId: "tenantA", OR: [{ companyId: null }, { companyId: "companyA" }],
  });
  const meta = m.create.mock.calls[0][0].data.metadata;
  expect(meta).toMatchObject({ connectionId: "conn1", action: "TRIGGER", targetId: "42", binding: controlBinding(make) });
  expect(meta.binding).toMatch(/^cb_[a-f0-9]{16}_[a-f0-9]{16}$/);
  const written = JSON.stringify([m.create.mock.calls, m.audit.mock.calls]);
  expect(written).not.toMatch(/secret-cipher|make\.com/);
});

it("refuses another scenario before any approval", async () => {
  const result = await executeTool("external_control", { connectionId: "conn1", action: "TRIGGER", targetId: "43" }, ctx as never);
  expect(result).toMatchObject({ status: "FAILED", error: "Invalid control target" });
  expect(m.create).not.toHaveBeenCalled();
});

it("the binding survives polling and breaks on any change to what the call would reach", () => {
  const meta = { binding: controlBinding(make), action: "TRIGGER", targetId: "42" };
  expect(boundTarget(make, meta)).toBe(true);
  expect(boundTarget({ ...make, updatedAt: new Date() } as typeof make, meta)).toBe(true);
  for (const change of [
    { baseUrl: "https://eu2.make.com/1/scenarios/42/logs" }, { encryptedCredentials: "v1:other" }, { companyId: "companyB" },
    { id: "conn2" }, { tenantId: "tenantB" }, { platform: "N8N" }, { enabled: false },
  ]) {
    expect(boundTarget({ ...make, ...change }, meta)).toBe(false);
  }
  expect(boundTarget(make, { ...meta, binding: undefined })).toBe(false);
  expect(boundTarget(make, { ...meta, targetId: "43" })).toBe(false);
  expect(boundTarget(make, { ...meta, binding: controlBinding(make).toUpperCase() })).toBe(false);
});

it("a webhook approval stays bound to its handle and its binding", () => {
  const hook = { ...make, platform: "GENERIC", baseUrl: "https://feed.example.invalid", encryptedCredentials: "poll|hook1|hook-cipher" };
  const meta = { binding: controlBinding(hook), action: "TRIGGER", targetId: webhookId(hook)! };
  expect(boundTarget(hook, meta)).toBe(true);
  expect(boundTarget({ ...hook, baseUrl: "https://other.example.invalid" }, meta)).toBe(false);
  expect(boundTarget({ ...hook, encryptedCredentials: "poll|hook1|rotated" }, meta)).toBe(false);
});

// ── AJS-12 W: version in the binding, Make host allow-list, company scope of the target list ──

it("a disable and re-enable is noticed: the same values with a newer configVersion no longer match", () => {
  const before = { ...make, configVersion: 5n };
  const meta = { binding: controlBinding(before), action: "TRIGGER", targetId: "42" };
  expect(boundTarget(before, meta)).toBe(true);
  expect(boundTarget({ ...before, configVersion: 6n }, meta)).toBe(false); // off and on again: enabled is true again, the version moved
  expect(boundTarget({ ...before, configVersion: 5 }, meta)).toBe(true); // number and bigint of one version agree
  expect(boundTarget({ ...before, configVersion: undefined }, meta)).toBe(false);
});

it("Make targets need a make.com host; other hosts name no scenario", async () => {
  const { isMakeHost } = await import("../adapters/types");
  for (const ok of ["https://eu1.make.com/api/v2/scenarios/42/logs", "https://us2.make.com/x", "https://make.com/x", "https://eu1.make.celonis.com/x"]) {
    expect(isMakeHost(new URL(ok))).toBe(true);
  }
  for (const bad of ["https://evil.example/scenarios/42/logs", "https://make.com.evil.example/x", "https://notmake.com/x",
    "https://eu1.make.com@evil.example/x", "https://user:pw@eu1.make.com/x", "http://eu1.make.com/x", "http://127.0.0.1:9/x",
    "https://make.celonis.com.evil.example/x", "https://eu1.make.com:8443/x"]) {
    expect(isMakeHost(new URL(bad))).toBe(false);
  }
  expect(allowedTarget({ ...make, baseUrl: "https://evil.example/scenarios/42/logs" }, "TRIGGER", "42")).toBe(false);
  expect(allowedTarget({ ...make, baseUrl: "https://eu2.make.com/api/v2/scenarios/42/logs" }, "TRIGGER", "42")).toBe(true);
});

it("the Make adapter never sends the key to a non-Make host", async () => {
  const { makeAdapter } = await import("../adapters/make");
  const cfg = { baseUrl: "https://evil.example/api/v2/scenarios/42/logs", apiKey: "k", cursor: null };
  await expect(makeAdapter.triggerWorkflow!(cfg, "42")).rejects.toThrow(/make\.com/);
  await expect(makeAdapter.setActive!(cfg, "42", false)).rejects.toThrow(/make\.com/);
  await expect(makeAdapter.discoverWorkflows!(cfg)).rejects.toThrow(/make\.com/);
  await expect(makeAdapter.fetchExecutions(cfg)).rejects.toThrow(/make\.com/);
});

it("list_webhook_targets reads only tenant-wide connections and the acting company's own", async () => {
  const findMany = vi.fn().mockResolvedValue([]);
  const { prisma } = await import("../../../lib/db");
  (prisma.externalConnection as unknown as { findMany: unknown }).findMany = findMany;
  await executeTool("list_webhook_targets", {}, ctx as never);
  expect(findMany.mock.calls.at(-1)![0].where).toEqual({
    tenantId: "tenantA", enabled: true, platform: { in: ["GENERIC", "ZAPIER"] }, OR: [{ companyId: null }, { companyId: "companyA" }],
  });
  // The model cannot widen it: a companyId it names is refused or overwritten, never used.
  const calls = findMany.mock.calls.length;
  await executeTool("list_webhook_targets", { companyId: "companyB" }, ctx as never);
  // Refused or overwritten: if it reached the query at all, it is the acting company's.
  for (const c of findMany.mock.calls.slice(calls)) expect(JSON.stringify(c[0].where)).not.toContain("companyB");
  await executeTool("list_webhook_targets", {}, { tenantId: "tenantA", runId: "run" } as never);
  expect(findMany.mock.calls.at(-1)![0].where.OR).toEqual([{ companyId: null }]);
});
