/** BRA-532 (SOH-11). Membership removal and role change call the selection hook after commit. Synthetic only. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ member: vi.fn(), company: vi.fn(), order: [] as string[] }));
const state = vi.hoisted(() => ({ role: "MEMBER", owners: 2, fail: false }));
vi.mock("../knowledge-selection-hooks", () => ({
  revokeKnowledgeMember: (...a: unknown[]) => { hooks.order.push("revoke"); hooks.member(...a); },
  revokeKnowledgeCompany: hooks.company,
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/db", () => {
  const tx = {
    $queryRaw: async () => [{ id: "co-1" }],
    user: { findFirst: async () => ({ role: "ADMIN" }) },
    companyMember: {
      findFirst: async () => ({ id: "m-2", role: state.role, createdAt: new Date(0), user: { name: "B", email: "b@example.invalid" } }),
      count: async () => state.owners,
      updateMany: async () => ({ count: 1 }),
      deleteMany: async () => ({ count: 1 }),
    },
    activityLog: { create: async () => { if (state.fail) throw new Error("synthetic rollback"); } },
  };
  return {
    prisma: {},
    tenantTx: async (fn: (t: unknown) => unknown) => { const out = await fn(tx); hooks.order.push("commit"); return out; },
  };
});

const { companyMembersRouter } = await import("../../company/members");

function route(method: string, path: string) {
  const layer = (companyMembersRouter as any).stack.find((x: any) => x.route?.path === path && x.route.methods[method]);
  const handlers = layer.route.stack.map((x: any) => x.handle);
  return async (body?: unknown) => {
    const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
    let err: any;
    const req = { params: { id: "co-1", userId: "u-2" }, body, auth: { tenantId: "t-1", userId: "u-1", role: "ADMIN" } };
    for (const h of handlers) {
      let advanced = false;
      await h(req, res, (e?: unknown) => { advanced = true; err = e; });
      if (!advanced || err) break;
    }
    return { res, err };
  };
}
const patch = route("patch", "/:userId");
const del = route("delete", "/:userId");

beforeEach(() => {
  hooks.member.mockReset(); hooks.order = [];
  state.role = "MEMBER"; state.owners = 2; state.fail = false;
});

describe("membership hooks wiring", () => {
  it("a demotion revokes the member's selections in that company after commit", async () => {
    state.role = "OWNER";
    const { res, err } = await patch({ role: "MEMBER" });
    expect(err).toBeUndefined();
    expect(res.body).toMatchObject({ userId: "u-2", role: "MEMBER" });
    expect(res.body).not.toHaveProperty("changed");
    expect(hooks.member).toHaveBeenCalledWith({ tenantId: "t-1", userId: "u-2" }, "co-1");
    expect(hooks.order).toEqual(["commit", "revoke"]);
  });

  it("an unchanged role or a rolled-back role change revokes nothing", async () => {
    await patch({ role: "MEMBER" });
    expect(hooks.member).not.toHaveBeenCalled();
    state.role = "OWNER";
    state.fail = true;
    expect((await patch({ role: "MEMBER" })).err).toBeTruthy();
    expect(hooks.member).not.toHaveBeenCalled();
  });

  it("a removal revokes after commit, and a rolled-back removal revokes nothing", async () => {
    const { err } = await del();
    expect(err).toBeUndefined();
    expect(hooks.member).toHaveBeenCalledWith({ tenantId: "t-1", userId: "u-2" }, "co-1");
    expect(hooks.order).toEqual(["commit", "revoke"]);
    hooks.member.mockReset(); hooks.order = [];
    state.fail = true;
    expect((await del()).err).toBeTruthy();
    expect(hooks.member).not.toHaveBeenCalled();
  });
});
