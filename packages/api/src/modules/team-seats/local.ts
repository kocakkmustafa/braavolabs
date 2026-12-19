import { PLAN_PRICING } from "@ai-company-os/core";

type Member = { tenantId: string; userId: string; canManageSeats: boolean };
type Change = { action: "assign" | "revoke"; userId: string };

function validId(id: string) {
  return typeof id === "string" && id.length > 0 && id.trim() === id;
}

/**
 * One in-memory instance per trusted Team snapshot. Capacity is supplied
 * by the caller, never inferred from price or a client purchase claim.
 * Callers must authenticate the actor and replace this snapshot on grant
 * or entitlement changes. No persistence or cross-process exclusion.
 */
export function localTeamSeats(tenantId: string, capacity: number, members: readonly Member[]) {
  if (!validId(tenantId) || !Number.isSafeInteger(capacity) || capacity < 0) {
    throw new Error("Invalid team capacity or tenant");
  }
  const roster = new Map<string, boolean>();
  for (const member of members) {
    if (member.tenantId !== tenantId || !validId(member.userId) || roster.has(member.userId)) {
      throw new Error("Invalid team membership");
    }
    roster.set(member.userId, member.canManageSeats === true);
  }

  let assigned = new Set<string>();
  let revision = 0;

  return {
    snapshot() {
      return {
        revision,
        assigned: [...assigned],
        monthlyUsd: assigned.size * PLAN_PRICING.TEAM.monthlyUsd,
      };
    },

    // Trusted membership removal event, independent of seat administration.
    memberRemoved(event: { tenantId: string; userId: string }) {
      if (event.tenantId !== tenantId || !roster.delete(event.userId)) return false;
      assigned.delete(event.userId);
      revision++;
      return true;
    },

    // Stage the whole transfer before publishing. A stale retry cannot
    // resurrect a revoked assignment or overwrite a concurrent edit.
    apply(actor: { tenantId: string; userId: string }, expected: number, changes: readonly Change[]) {
      if (actor.tenantId !== tenantId || !roster.get(actor.userId)) return "forbidden";
      if (expected !== revision) return "stale";
      const next = new Set(assigned);
      for (const { action, userId } of changes) {
        if (!roster.has(userId)) return "not-member";
        if (action === "assign") next.add(userId);
        else if (action === "revoke") next.delete(userId);
        else return "invalid";
      }
      if (next.size > capacity) return "full";
      if (next.size === assigned.size && [...next].every(id => assigned.has(id))) {
        return "unchanged";
      }
      assigned = next;
      revision++;
      return "applied";
    },
  };
}
