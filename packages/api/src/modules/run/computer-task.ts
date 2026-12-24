import { createHash } from "node:crypto";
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
  return typeof kind === "string" && /^[a-z][a-z0-9.-]{0,63}$/.test(kind) && !["computer.effect", "computer.look", "computer.picture", "computer.open"].includes(kind)
    ? input as Prisma.InputJsonObject : null;
}

/** The stored work as the person reads it before the launch, and the hash the launch sends back. Characters that no
 * screen shows, that reorder text or that look like an ordinary space are written as escapes, so that what is read is what runs. */
export function computerWork(pipeline: Pipe): { text: string; hash: string } | null {
  const input = computerTaskInput(pipeline);
  if (!input) return null;
  const text = JSON.stringify(input, null, 2).replace(/(?![\n ])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}⠀]/gu,
    c => [...Array(c.length).keys()].map(i => "\\u" + c.charCodeAt(i).toString(16).padStart(4, "0")).join(""));
  return { text, hash: createHash("sha256").update(text).digest("hex") };
}

/** Whether only run-on-computer may start this pipeline: any other start would reach whichever computer asks first, or
 * none. Loaded late: every tick and delivery asks this, and almost no pipeline is such a task. */
export const onlyOnComputer = async (pipeline: Pipe): Promise<boolean> =>
  process.env.COMPUTER_TARGET === "true" && computerTaskInput(pipeline) !== null &&
  (await import("./computer-target")).computerTargetEnabled();

/** A run for a computer is started again only by its owner: it would come back to that person's computer. Whatever the switch says. */
export const notTheirComputer = (run: { targetComputerId?: string | null; ownerUserId?: string | null }, userId: string) =>
  Boolean(run.targetComputerId) && run.ownerUserId !== userId;

/** Why a run that names a computer must not go on: its pipeline has work for the server. Asked whatever the switch says. */
export const targetRunRefused = (run: { targetComputerId?: string | null; pipeline: Pipe }) =>
  Boolean(run.targetComputerId) && !onlyComputerStep(run.pipeline);
