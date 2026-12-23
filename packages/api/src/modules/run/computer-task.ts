import type { Prisma } from "@prisma/client";

// KOD-02: which pipeline is a task for a computer (computer-target.md). Pure; the runner reads it for every run.

export type Pipe = { pipelineType?: unknown; steps?: unknown } | null | undefined;

/** The one step of a pipeline that runs only on a computer, or null. */
function onlyComputerStep(pipeline: Pipe): Record<string, unknown> | null {
  if (!pipeline || (pipeline.pipelineType ?? "SEQUENTIAL") !== "SEQUENTIAL") return null;
  if (!Array.isArray(pipeline.steps) || pipeline.steps.length !== 1) return null;
  const config = (pipeline.steps[0] as { config?: unknown } | null)?.config;
  return config && typeof config === "object" && (config as Record<string, unknown>).executionHost === "computer"
    ? config as Record<string, unknown> : null;
}

/** The work itself: `config.input` of that step, an object with a `kind` the host knows. A supervised
 * effect (click, text, keys) is never stored work: it is bound to one picture or one moment. */
export function computerTaskInput(pipeline: Pipe): Prisma.InputJsonObject | null {
  const input = onlyComputerStep(pipeline)?.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { kind } = input as { kind?: unknown };
  return typeof kind === "string" && /^[a-z][a-z0-9.-]{0,63}$/.test(kind) && !["computer.effect", "computer.look"].includes(kind)
    ? input as Prisma.InputJsonObject : null;
}

/** Why a run that names a computer must not go on: its pipeline has work for the server. Asked whatever the switch says. */
export const targetRunRefused = (run: { targetComputerId?: string | null; pipeline: Pipe }) =>
  Boolean(run.targetComputerId) && !onlyComputerStep(run.pipeline);
