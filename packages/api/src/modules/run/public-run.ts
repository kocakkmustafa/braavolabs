import type { Run } from "@prisma/client";

/**
 * Run columns that no answer carries yet. Who consented, whose provider account
 * pays and which computer was asked for are facts for the reservation and the
 * spend gate; the feature that shows one of them takes it out of this list.
 */
export const INTERNAL_RUN_COLUMNS = [
  "ownerConsentUserId",
  "ownerConsentPlanHash",
  "memberPayerUserId",
  "memberPayerProvider",
  "targetComputerId",
  // GUV-03: which worker has the run (run-owner.ts).
  "ownerFence",
  "ownerUntil",
  "ownerSweeps",
] as const satisfies readonly (keyof Run)[];

type InternalRunColumn = (typeof INTERNAL_RUN_COLUMNS)[number];

/** The run row without its internal columns. */
export function toPublicRun<T extends object>(run: T): Omit<T, InternalRunColumn> {
  const row = { ...run } as Record<string, unknown>;
  for (const column of INTERNAL_RUN_COLUMNS) delete row[column];
  return row as Omit<T, InternalRunColumn>;
}
