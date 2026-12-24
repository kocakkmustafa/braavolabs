import { describe, expect, it } from "vitest";
import { localTeamSeats } from "./local";

const actor = { tenantId: "t", userId: "manager" };
const members = ["manager", "a", "b", "c"].map(userId => ({
  tenantId: "t", userId, canManageSeats: userId === "manager",
}));
const create = (capacity = 1) => localTeamSeats("t", capacity, members, undefined, 39);
const assign = (userId: string) => ({ action: "assign" as const, userId });
const revoke = (userId: string) => ({ action: "revoke" as const, userId });

describe("local Team seats", () => {
  it("rejects foreign tenants, non-managers, missing actors and non-members", () => {
    const seats = create();
    for (const who of [{ ...actor, tenantId: "other" }, members[1], { ...actor, userId: "unknown" }]) {
      expect(seats.apply(who, 0, [assign("a")])).toBe("forbidden");
    }
    expect(seats.apply(actor, 0, [assign("unknown")])).toBe("not-member");
    expect(seats.snapshot()).toEqual({ revision: 0, assigned: [], monthlyUsd: 0 });
  });

  it("rejects ambiguous or foreign membership snapshots", () => {
    expect(() => localTeamSeats("t", 1, [...members, members[0]])).toThrow();
    expect(() => localTeamSeats("other", 1, members)).toThrow();
  });

  it.each([-1, 1.5, Infinity, NaN])("rejects invalid capacity %s", capacity => {
    expect(() => create(capacity)).toThrow();
  });

  it("honors zero capacity", () => {
    expect(create(0).apply(actor, 0, [assign("a")])).toBe("full");
  });

  it("counts distinct assigned members at USD 39 per month", () => {
    const seats = create(2);
    expect(seats.apply(actor, 0, [assign("a"), assign("a"), assign("b")])).toBe("applied");
    seats.snapshot().assigned.pop();
    expect(seats.apply(actor, 1, [assign("a")])).toBe("unchanged");
    expect(seats.snapshot()).toEqual({ revision: 1, assigned: ["a", "b"], monthlyUsd: 78 });
  });

  it("admits only one competing writer for the last seat", async () => {
    const seats = create();
    const results = await Promise.all(["a", "b"].map(async id => {
      const { revision } = seats.snapshot();
      await Promise.resolve();
      return seats.apply(actor, revision, [assign(id)]);
    }));
    expect(results.sort()).toEqual(["applied", "stale"]);
    expect(seats.apply(actor, 1, [assign("c")])).toBe("full");
    expect(seats.snapshot().assigned).toHaveLength(1);
  });

  it("rolls back failed transfers and allows an atomic replacement", () => {
    const seats = create();
    seats.apply(actor, 0, [assign("a")]);
    const before = seats.snapshot();
    expect(seats.apply(actor, 1, [revoke("a"), assign("b"), assign("c")])).toBe("full");
    expect(seats.apply(actor, 1, [revoke("a"), assign("x")])).toBe("not-member");
    expect(seats.snapshot()).toEqual(before);
    expect(seats.apply(actor, 1, [assign("b"), revoke("a")])).toBe("applied");
    expect(seats.snapshot().assigned).toEqual(["b"]);
  });

  it("revokes without removing membership and blocks delayed retries", () => {
    const seats = create();
    seats.apply(actor, 0, [assign("a")]);
    expect(seats.apply(actor, 1, [revoke("a")])).toBe("applied");
    expect(seats.apply(actor, 2, [revoke("a")])).toBe("unchanged");
    expect(seats.apply(actor, 0, [assign("a")])).toBe("stale");
    expect(seats.snapshot().monthlyUsd).toBe(0);
    expect(seats.apply(actor, 2, [assign("a")])).toBe("applied");
  });

  it("releases on departure once and removes management authority", () => {
    const seats = create();
    seats.apply(actor, 0, [assign("a")]);
    expect(seats.memberRemoved({ ...members[1], tenantId: "other" })).toBe(false);
    expect(seats.memberRemoved(members[1])).toBe(true);
    expect(seats.memberRemoved(members[1])).toBe(false);
    expect(seats.apply(actor, 1, [assign("b")])).toBe("stale");
    expect(seats.apply(actor, 2, [assign("a")])).toBe("not-member");
    expect(seats.apply(actor, 2, [assign("b")])).toBe("applied");
    seats.memberRemoved(actor);
    expect(seats.apply(actor, 4, [revoke("b")])).toBe("forbidden");
  });

  it("starts from a stored revision and lets seats be taken away while over capacity", () => {
    const seats = localTeamSeats("t", 0, members, { revision: 4, assigned: members.map(m => m.userId) });
    expect(seats.snapshot()).toMatchObject({ revision: 4, monthlyUsd: null });
    const [first, second] = members.map(m => m.userId);
    const manager = { tenantId: "t", userId: members.find(m => m.canManageSeats)!.userId };
    expect(seats.apply(manager, 4, [{ action: "revoke", userId: second! }])).toBe("applied");
    expect(seats.apply(manager, 5, [{ action: "revoke", userId: first! }, { action: "assign", userId: second! }])).toBe("full");
    expect(() => localTeamSeats("t", 1, members, { revision: 1, assigned: ["stranger"] })).toThrow();
  });
});
