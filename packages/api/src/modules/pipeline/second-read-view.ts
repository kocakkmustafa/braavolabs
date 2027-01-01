/** KOD-10: what was stored about a reading, as the run page and the schedule ask for it. The reading itself: second-read.ts. */
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { readerOf, secondReadEnabled } from "./second-read-choice";

/** Why nobody read the result. Clients have a text for each and a general one for a code they do not know. */
export type NotReadCode =
  | "no_room" | "price_unknown" | "not_allowed" | "no_model" | "same_model" | "stays_local" | "no_text" | "too_long"
  | "run_stopped" | "no_answer" | "unreadable" | "interrupted" | "delegated";

/** What GET /runs/:id shows beside a step. */
export type SecondRead =
  | { state: "ok" | "risky"; model: string; reason: string; costUsd: number }
  | { state: "not_read"; model: string; code: NotReadCode; costUsd?: number };

/** As it is stored in `mode_detail.secondRead`. `of`: the result it is about. */
export type Stored = SecondRead & { of?: string };

/** The run was paused because of a reading. */
export const PARKED = "run.second_read_wait";
/** It has to be, before its next stage: it waited for something else when the step was closed. */
export const WISHED = "run.second_read_wish";

/** `parked`: this pause is the last thing that happened to the run. Else it still has to be paused for the step in `details`. */
export interface Wait { runId: string; parked: boolean; details: Prisma.JsonObject }

/**
 * Those of these runs whose owner was to look at a result first and has not continued them since. Only a person who continues
 * the paused run ends that; an answer to something else, or a retry after another step failed, does not.
 */
export async function waits(tenantId: string, runIds: string[]): Promise<Wait[]> {
  if (runIds.length === 0) return [];
  const rows = await prisma.activityLog.findMany({
    where: { tenantId, resource: "run", resourceId: { in: runIds },
      action: { in: [PARKED, WISHED, "run.milestone_evidence_missing", "run.pause", "run.resume", "run.retry"] } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { resourceId: true, action: true, details: true },
  });
  return runIds.flatMap((runId): Wait[] => {
    const own = rows.filter((row) => row.resourceId === runId);
    const last = own.find((row) => [PARKED, WISHED, "run.resume"].includes(row.action) ||
      (row.action === "run.retry" && (row.details as { from?: unknown } | null)?.from === "PAUSED"));
    return last?.action === PARKED || last?.action === WISHED
      ? [{ runId, parked: own[0] === last && last.action === PARKED, details: (last.details ?? {}) as Prisma.JsonObject }] : [];
  });
}

/** The paused run of this pipeline that waits for a person because of a reading. A schedule starts no second one beside it. */
export async function waitingForReader(tenantId: string, pipelineId: string): Promise<string | null> {
  if (!secondReadEnabled()) return null;
  const paused = await prisma.run.findMany({ where: { pipelineId, tenantId, status: "PAUSED" }, select: { id: true } });
  return (await waits(tenantId, paused.map((run) => run.id)))[0]?.runId ?? null;
}

/** A delegated task of a manager is not read yet (second-read.md). Where its agent names a reader, the step says so. */
export function delegatedReading(agent: { modelModeConfig?: unknown }): { modeDetail?: Prisma.InputJsonValue } {
  const choice = secondReadEnabled() ? readerOf({}, agent) : null;
  const stored: Stored | null = choice && { state: "not_read", model: choice.model, code: "delegated" };
  return stored ? { modeDetail: { secondRead: stored } as unknown as Prisma.InputJsonValue } : {};
}

export function storedIn(modeDetail: unknown): Stored | null {
  const value = (modeDetail as { secondRead?: unknown } | null | undefined)?.secondRead;
  return value && typeof value === "object" && typeof (value as Stored).state === "string" && typeof (value as Stored).model === "string" ? value as Stored : null;
}

/** A step of the run detail: the reading is its own field, and only of a step that is done. Switch off: no field at all. */
export function stepWithReading<S extends { status: string; modeDetail: unknown }>(step: S): S & { secondRead?: SecondRead } {
  const stored = storedIn(step.modeDetail);
  if (!stored) return step;
  const { secondRead: _stored, ...rest } = step.modeDetail as Record<string, unknown>;
  const clean = { ...step, modeDetail: Object.keys(rest).length ? rest : null };
  if (!secondReadEnabled() || step.status !== "COMPLETED") return clean;
  const { of: _of, ...shown } = stored;
  return { ...clean, secondRead: shown };
}

export interface RunReadings { ok: number; risky: number; notRead: number; waits: boolean }

/** What the readings say about the run: how many steps of each kind, and whether it waits for a person because of one. */
export async function runReadings(run: { id: string; status: string }, tenantId: string, steps: readonly { secondRead?: SecondRead }[]): Promise<RunReadings | null> {
  if (!secondReadEnabled()) return null;
  const count = (state: SecondRead["state"]) => steps.filter((s) => s.secondRead?.state === state).length;
  const found = { ok: count("ok"), risky: count("risky"), notRead: count("not_read") };
  if (found.ok + found.risky + found.notRead === 0) return null;
  return { ...found, waits: run.status === "PAUSED" && (await waits(tenantId, [run.id])).length > 0 };
}
