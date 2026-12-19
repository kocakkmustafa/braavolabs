import { randomBytes } from "node:crypto";
import { expect, test, vi } from "vitest";
import { runWithTenant } from "../../lib/tenant-context";
import { installationContext, scopes, seal } from "./provider";
import { slackTaskLookup } from "./task-authority";

const tx = vi.hoisted(() => ({
  user: { findFirst: vi.fn() },
  companyMember: { findFirst: vi.fn() },
  company: { findFirst: vi.fn() },
  slackInstallation: { findUnique: vi.fn() },
}));
vi.mock("../../lib/db", () => ({ tenantTx: (read: (db: typeof tx) => unknown) => read(tx) }));

function fixture() {
  const config = { app: "A1", key: randomBytes(32) };
  const cache = { get: vi.fn().mockResolvedValue(null) };
  const task = { taskId: "task", tenantId: "tenant", ownerId: "owner", companyId: "company",
    grantId: "grant", workspaceId: "T1", channel: "C1", threadTs: "123.456789", revoked: false };
  const source = vi.fn().mockResolvedValue(task);
  const req = { auth: { tenantId: "tenant", userId: "owner", role: "OWNER" }, body: task };
  const grant = { id: "grant", appId: "A1", tenantId: "tenant", teamId: "T1", scopes, revoking: false,
    sealed: seal(config.key, installationContext("A1", "tenant", "T1"), "synthetic") };
  tx.user.findFirst.mockResolvedValue({ role: "ADMIN" });
  tx.companyMember.findFirst.mockResolvedValue({ id: "member" });
  tx.company.findFirst.mockResolvedValue({ id: "company" });
  tx.slackInstallation.findUnique.mockResolvedValue(grant);
  const lookup = slackTaskLookup(config, cache, source);
  const read = () => runWithTenant("tenant", () => lookup(req, "task"));
  return { config, cache, task, source, req, grant, lookup, read };
}

test("neither matching client fields nor an unscoped lookup establishes ownership", async () => {
  const { config, cache, req, lookup, source, read } = fixture();
  expect(await lookup(req, "task")).toBeNull();
  expect(await runWithTenant("other", () => lookup(req, "task"))).toBeNull();
  expect(await runWithTenant("tenant", () => slackTaskLookup(config, cache)(req, "task"))).toBeNull();
  expect(source).not.toHaveBeenCalled();
  source.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error());
  expect(await read()).toBeNull();
  expect(await read()).toBeNull();
});

test("reads original scope only, rechecks current authority and never exports credentials", async () => {
  const { source, read, cache, task, grant } = fixture();
  expect(await read()).toEqual({ taskId: "task", tenantId: "tenant", userId: "owner", companyId: "company",
    workspaceId: "T1", grantId: "grant", channel: "C1", threadTs: "123.456789" });
  expect(source).toHaveBeenCalledWith(tx, "tenant", "task");
  expect(tx.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: "tenant", id: "owner" } }));
  expect(tx.company.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { tenantId: "tenant", id: "company", status: "ACTIVE" },
  }));
  for (const change of [{ taskId: "other" }, { tenantId: "other" }, { ownerId: "other" },
    { workspaceId: "T2" }, { grantId: "old" }, { revoked: true }, { revoked: undefined }, { channel: "" }]) {
    source.mockResolvedValueOnce({ ...task, ...change });
    expect(await read()).toBeNull();
  }
  for (const change of [{ id: "new" }, { tenantId: "other" }, { teamId: "T2" }, { appId: "A2" },
    { revoking: true }, { scopes: [] }, { sealed: "corrupt" }]) {
    tx.slackInstallation.findUnique.mockResolvedValueOnce({ ...grant, ...change });
    expect(await read()).toBeNull();
  }
  tx.slackInstallation.findUnique.mockResolvedValueOnce(null);
  expect(await read()).toBeNull();
  tx.company.findFirst.mockResolvedValueOnce(null);
  expect(await read()).toBeNull();
  expect(tx.companyMember.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { tenantId: "tenant", companyId: "company", userId: "owner" },
  }));
  tx.companyMember.findFirst.mockResolvedValueOnce(null);
  expect(await read()).toBeNull();
  tx.user.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ role: "MEMBER" });
  expect(await read()).toBeNull();
  expect(await read()).toBeNull();
  cache.get.mockResolvedValueOnce("1").mockRejectedValueOnce(new Error());
  expect(await read()).toBeNull();
  expect(await read()).toBeNull();
  expect(cache.get).toHaveBeenCalledWith("slack:revoked:T1");
});
