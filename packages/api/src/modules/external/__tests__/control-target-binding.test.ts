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
