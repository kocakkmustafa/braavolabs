import { env } from "../config/env";
import { prisma } from "./db";

export class BlindToDatabaseError extends Error {}

/**
 * BRA-112 phase 2 has two switches, one in the database (`app.rls_fail_closed`) and one here (RLS_BIND_SYSTEM_SCOPE).
 * Database on and API off is the one wrong pair: sign-in, webhooks and every worker would see no rows, without an error.
 * The database check of /health and /ready then fails, so a deploy stops instead of going on blind.
 */
export function assertRlsSwitchesAgree(answer: unknown, bindsSystemScope: boolean): void {
  const value = (answer as Array<{ failClosed?: unknown }> | null | undefined)?.[0]?.failClosed;
  const failClosed = typeof value === "string" && ["on", "true", "1"].includes(value.toLowerCase());
  if (failClosed && !bindsSystemScope) {
    throw new BlindToDatabaseError("The database is fail-closed (app.rls_fail_closed) but RLS_BIND_SYSTEM_SCOPE is off");
  }
}

/** Asks the database and throws when this process would see no rows. */
export async function assertDatabaseIsReadable(): Promise<void> {
  assertRlsSwitchesAgree(
    await prisma.$queryRaw`SELECT current_setting('app.rls_fail_closed', true) AS "failClosed"`, env.RLS_BIND_SYSTEM_SCOPE);
}

/**
 * For a job whose row is not there: gone, or not visible to this process? A worker has no health check, and a job that
 * ends quietly leaves no trace, so the second case must fail the job (a run is tried once more, a schedule is not). Only asked with the switch off: with it on, both agree.
 */
export async function assertRowIsReallyGone(): Promise<void> {
  if (!env.RLS_BIND_SYSTEM_SCOPE) await assertDatabaseIsReadable();
}

/** Before a worker process takes its first job. A database that does not answer yet is no reason to stay down. */
export async function refuseToWorkBlind(): Promise<void> {
  await assertDatabaseIsReadable().catch((error: unknown) => {
    if (error instanceof BlindToDatabaseError) throw error;
  });
}
