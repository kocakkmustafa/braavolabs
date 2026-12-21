// MAL-11: a queued pipeline run dispatches under a team model policy only as
// its own server-written owner, re-read under the run's tenant (synthetic).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { teamDispatch, withRunOwnerActor } from "../team-model-policy";
import { currentTenantId } from "../../lib/tenant-context";

const db = vi.hoisted(() => ({
  run: { findFirst: vi.fn() },
  user: { findFirst: vi.fn() },
  companyMember: { findFirst: vi.fn() },
}));
vi.mock("../../lib/db", () => ({ prisma: db }));

const model = { provider: "CEREBRAS" as const, model: "gpt-oss-120b", apiKey: "" };
const rule = { tenantId: "a", companyId: "c", allowed: [{ provider: model.provider, model: model.model }], maxEffort: "medium" };
const team = { tenantId: "a", companyId: "c" };
const runRow = (over: object = {}) => ({ ownerUserId: "u", tenantId: "a", pipeline: { companyId: "c", company: { tenantId: "a" } }, ...over });
const attempt = () => teamDispatch("a", team)!(model, "high");
const seen: (string | undefined)[] = [];

beforeEach(() => {
  vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([rule]));
  seen.length = 0;
  db.run.findFirst.mockReset().mockResolvedValue(runRow());
  db.user.findFirst.mockReset().mockImplementation(async () => { seen.push(currentTenantId()); return { role: "ADMIN" }; });
  db.companyMember.findFirst.mockReset().mockImplementation(async () => { seen.push(currentTenantId()); return { user: { role: "ADMIN" } }; });
});
afterEach(() => vi.unstubAllEnvs());

it("binds the run owner with the current role, under the run's tenant, and rechecks each attempt", async () => {
  await withRunOwnerActor("r1", "a", async () => {
    expect(await attempt()).toBe("medium");
    db.companyMember.findFirst.mockResolvedValueOnce({ user: { role: "MEMBER" } }).mockResolvedValueOnce(null);
    await expect(attempt()).rejects.toThrow("Team model");
    await expect(attempt()).rejects.toThrow("Team model");
  });
  expect(db.run.findFirst.mock.calls[0][0].where).toEqual({ id: "r1", pipeline: { company: { tenantId: "a" } } });
  expect(db.user.findFirst.mock.calls[0][0].where).toEqual({ id: "u", tenantId: "a" });
  expect(db.companyMember.findFirst.mock.calls[0][0].where).toMatchObject({ tenantId: "a", companyId: "c", userId: "u" });
  expect(seen.every(t => t === "a")).toBe(true);
});

it("leaves an unconfigured installation untouched: no read, no binding", async () => {
  vi.stubEnv("TEAM_MODEL_POLICIES", undefined);
  const out = await withRunOwnerActor("r1", "a", async () => teamDispatch("a", team));
  expect(out).toBeUndefined();
  expect(db.run.findFirst).not.toHaveBeenCalled();
  expect(db.user.findFirst).not.toHaveBeenCalled();
});

it("does not bind or read the user for a tenant without a policy", async () => {
  db.run.findFirst.mockResolvedValue(runRow({ tenantId: "b", pipeline: { companyId: "x", company: { tenantId: "b" } } }));
  const out = await withRunOwnerActor("r1", "b", async () => teamDispatch("b", { tenantId: "b", companyId: "x" }));
  expect(out).toBeUndefined();
  expect(db.user.findFirst).not.toHaveBeenCalled();
});

it("refuses dispatch for an ownerless, missing, foreign-owner or mismatched-tenant run", async () => {
  const cases: [() => void][] = [
    [() => db.run.findFirst.mockResolvedValue(runRow({ ownerUserId: null }))],
    [() => db.run.findFirst.mockResolvedValue(null)],
    [() => db.run.findFirst.mockRejectedValue(new Error("db down"))],
    [() => db.run.findFirst.mockResolvedValue(runRow({ tenantId: "b" }))],
    [() => db.user.findFirst.mockResolvedValue(null)],
    [() => db.user.findFirst.mockRejectedValue(new Error("db down"))],
  ];
  for (const [arrange] of cases) {
    arrange();
    const body = vi.fn(async () => { expect(() => teamDispatch("a", team)).toThrow("Team model"); });
    await withRunOwnerActor("r1", "a", body);
    expect(body).toHaveBeenCalledOnce();
    db.run.findFirst.mockReset().mockResolvedValue(runRow());
    db.user.findFirst.mockReset().mockResolvedValue({ role: "ADMIN" });
  }
});

it("stops authorizing once ownership of the run moves to someone else", async () => {
  await withRunOwnerActor("r1", "a", async () => {
    expect(await attempt()).toBe("medium");
    db.run.findFirst.mockResolvedValueOnce(null);
    await expect(attempt()).rejects.toThrow("Team model");
  });
  const recheck = db.run.findFirst.mock.calls[1][0];
  expect(recheck.where).toEqual({ id: "r1", ownerUserId: "u", pipeline: { companyId: "c", company: { tenantId: "a" } } });
});

it("never attributes a job that carries no tenant", async () => {
  const body = vi.fn(async () => { expect(() => teamDispatch("a", team)).toThrow("Team model"); });
  await withRunOwnerActor("r1", undefined, body);
  expect(body).toHaveBeenCalledOnce();
  expect(db.run.findFirst).not.toHaveBeenCalled();
});

it("binds the run's own company, never another team's", async () => {
  const body = vi.fn(async () => {
    expect(teamDispatch("a", team)).toBeTypeOf("function");
    expect(() => teamDispatch("a", { tenantId: "a", companyId: "other" })).toThrow("Team model");
  });
  await withRunOwnerActor("r1", "a", body);
  expect(body).toHaveBeenCalledOnce();
});

it("fails closed on a malformed policy while still running the job body", async () => {
  vi.stubEnv("TEAM_MODEL_POLICIES", "{");
  const body = vi.fn(async () => { expect(() => teamDispatch("a", team)).toThrow("Team model"); return 7; });
  expect(await withRunOwnerActor("r1", "a", body)).toBe(7);
  expect(body).toHaveBeenCalledOnce();
  expect(db.run.findFirst).not.toHaveBeenCalled();
});

it("keeps concurrent runs of different owners apart", async () => {
  db.run.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => runRow({ ownerUserId: where.id === "r1" ? "u1" : "u2" }));
  const users: string[] = [];
  db.companyMember.findFirst.mockImplementation(async ({ where }: { where: { userId: string } }) => {
    users.push(where.userId);
    return { user: { role: "ADMIN" } };
  });
  await Promise.all(["r1", "r2"].map(id => withRunOwnerActor(id, "a", async () => { await Promise.resolve(); return attempt(); })));
  expect(users.sort()).toEqual(["u1", "u2"]);
});
