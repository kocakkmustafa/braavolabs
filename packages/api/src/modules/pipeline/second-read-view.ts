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

/**
 * As it is stored in `mode_detail.secondRead`. `of`: the result it is about. `hold`: "wait for me". It is written together with the
 * verdict, and only a person who continues the paused run takes it away: nothing else says whether a run has to wait.
 */
export type Stored = SecondRead & { of?: string; hold?: true };

type Db = Prisma.TransactionClient | typeof prisma;

/** The finished steps of these runs whose result their owner was to look at first and has not yet. */
export function heldSteps(tenantId: string, runIds: string[], db: Db = prisma) {
  return db.runStep.findMany({
    where: { runId: { in: runIds }, status: "COMPLETED", modeDetail: { path: ["secondRead", "hold"], equals: true }, run: { pipeline: { company: { tenantId } } } },
    select: { id: true, runId: true, stepIndex: true, name: true, modeDetail: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

const setHold = async (tx: Prisma.TransactionClient, tenantId: string, step: { id: string; modeDetail: unknown }, hold: boolean) => {
  const { hold: _hold, ...reading } = storedIn(step.modeDetail)!;
  await tx.runStep.updateMany({
    where: { id: step.id, run: { pipeline: { company: { tenantId } } } },
    data: { modeDetail: { ...step.modeDetail as object, secondRead: { ...reading, ...(hold ? { hold } : {}) } } as unknown as Prisma.InputJsonValue },
  });
};

/**
 * A person continues the run, in the transaction that starts it. `from`: where that found the run. Only a paused run shows that it
 * waits for them, so only that press is their answer. Returns the steps it let go, for `holdAgain`.
 */
export async function letGo(tx: Prisma.TransactionClient, tenantId: string, runId: string, from: string): Promise<string[]> {
  if (!secondReadEnabled() || from !== "PAUSED") return [];
  const held = await heldSteps(tenantId, [runId], tx);
  for (const step of held) await setHold(tx, tenantId, step, false);
  return held.map((step) => step.id);
}

/** The queue refused the run that was to go on: nobody continued it. */
export async function holdAgain(tx: Prisma.TransactionClient, tenantId: string, stepIds: string[]): Promise<void> {
  if (stepIds.length === 0) return;
  const steps = await tx.runStep.findMany({ where: { id: { in: stepIds }, run: { pipeline: { company: { tenantId } } } }, select: { id: true, modeDetail: true } });
  for (const step of steps) if (storedIn(step.modeDetail)) await setHold(tx, tenantId, step, true);
}

/** The paused run of this pipeline that waits for a person because of a reading. A schedule starts no second one beside it. */
export async function waitingForReader(tenantId: string, pipelineId: string): Promise<string | null> {
  if (!secondReadEnabled()) return null;
  const paused = await prisma.run.findMany({ where: { pipelineId, tenantId, status: "PAUSED" }, select: { id: true } });
  return (await heldSteps(tenantId, paused.map((run) => run.id)))[0]?.runId ?? null;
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
  const { of: _of, hold: _hold, ...shown } = stored;
  return { ...clean, secondRead: shown };
}

export interface RunReadings { ok: number; risky: number; notRead: number; waits: boolean }

/** What the readings say about the run: how many steps of each kind, and whether it waits for a person because of one. */
export async function runReadings(run: { id: string; status: string }, tenantId: string, steps: readonly { secondRead?: SecondRead }[]): Promise<RunReadings | null> {
  if (!secondReadEnabled()) return null;
  const count = (state: SecondRead["state"]) => steps.filter((s) => s.secondRead?.state === state).length;
  const found = { ok: count("ok"), risky: count("risky"), notRead: count("not_read") };
  if (found.ok + found.risky + found.notRead === 0) return null;
  return { ...found, waits: run.status === "PAUSED" && (await heldSteps(tenantId, [run.id])).length > 0 };
}
