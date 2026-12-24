/**
 * KOD-04 / KOD-13: what an executor reports about one pull request repair round, so a merge of that
 * pull request can name the rounds before it. Contract for both sides: repair-merge-contract.md.
 *
 * One activity_log row per round. The row id is derived from tenant, company and round id, so a round
 * is stored once however often it is sent; all rows of one pull request share one resource id, which
 * the resource index serves.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { prisma } from "../../lib/db";
import { REPO_RE, SHA_RE } from "./deploy-health";

export const REPAIR_ROUND_ACTION = "repair_round.record";
/** Per pull request, over all rows. The executor's own limit is far lower; this only bounds what a member can write. */
export const MAX_ROUNDS_PER_PULL = 200;

export const RepairRoundSchema = z.object({
  version: z.literal("repair-round.v1"),
  roundId: z.string().uuid(),
  repository: z.string().toLowerCase().regex(REPO_RE),
  prNumber: z.number().int().safe().positive(),
  /** Head of the pull request the round worked on. */
  headSha: z.string().toLowerCase().regex(SHA_RE),
  cause: z.enum(["checks", "review", "conflict"]),
  /** `edits_kept`: changes a person approved are in the reporter's checkout. Not that they were pushed. */
  outcome: z.enum(["edits_kept", "no_edits", "stopped"]),
}).strict();
export type RepairRound = z.infer<typeof RepairRoundSchema>;

export type RoundsDb = { activityLog: Pick<typeof prisma.activityLog, "createMany" | "findFirst" | "findMany" | "count"> };
type Actor = { tenantId: string; companyId: string; userId: string };

export const pullResource = (companyId: string, repository: string, prNumber: number): string =>
  `repair:${companyId}:${repository}#${prNumber}`;
const rowId = (a: Actor, roundId: string): string =>
  `rr_${createHash("sha256").update(JSON.stringify([a.tenantId, a.companyId, roundId.toLowerCase()])).digest("hex").slice(0, 40)}`;

const FIELDS = ["roundId", "repository", "prNumber", "headSha", "cause", "outcome"] as const;

/** The caller has checked that the person belongs to the company. */
export async function recordRepairRound(db: RoundsDb, actor: Actor, round: RepairRound): Promise<"recorded" | "duplicate" | "conflict" | "full"> {
  const id = rowId(actor, round.roundId);
  const resourceId = pullResource(actor.companyId, round.repository, round.prNumber);
  const { version: _version, ...details } = round;
  const stored = async () => {
    const row = await db.activityLog.findFirst({ where: { id, tenantId: actor.tenantId }, select: { actor: true, details: true } });
    if (!row) return null;
    const d = row.details as Record<string, unknown> | null;
    return row.actor === actor.userId && FIELDS.every(k => d?.[k] === details[k]) ? "duplicate" as const : "conflict" as const;
  };
  const before = await stored();
  if (before) return before;
  if (await db.activityLog.count({ where: { tenantId: actor.tenantId, resourceId, action: REPAIR_ROUND_ACTION } }) >= MAX_ROUNDS_PER_PULL) return "full";
  const made = await db.activityLog.createMany({ skipDuplicates: true, data: [{ id, tenantId: actor.tenantId, actor: actor.userId,
    action: REPAIR_ROUND_ACTION, resource: "pull_request", resourceId, details: details as Prisma.InputJsonValue }] });
  return made.count === 1 ? "recorded" : await stored() ?? "conflict";
}

export type LinkedRound = Pick<RepairRound, "roundId" | "headSha" | "cause" | "outcome"> & { reportedBy: string; reportedAt: string };

/** The rounds of the named pull requests, oldest first, by `pullResource`. */
export async function roundsOf(db: RoundsDb, tenantId: string, resources: readonly string[]): Promise<Map<string, LinkedRound[]>> {
  const found = new Map<string, LinkedRound[]>();
  if (resources.length === 0) return found;
  const rows = await db.activityLog.findMany({
    where: { tenantId, resourceId: { in: [...new Set(resources)] }, action: REPAIR_ROUND_ACTION },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { resourceId: true, actor: true, details: true, createdAt: true } });
  for (const row of rows) {
    const d = row.details as unknown as RepairRound;
    const list = found.get(row.resourceId!) ?? [];
    list.push({ roundId: d.roundId, headSha: d.headSha, cause: d.cause, outcome: d.outcome, reportedBy: row.actor, reportedAt: row.createdAt.toISOString() });
    found.set(row.resourceId!, list);
  }
  return found;
}
