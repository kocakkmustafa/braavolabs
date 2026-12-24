/**
 * BRA-112 phase 2 has two switches, one in the database (`app.rls_fail_closed`) and one here (RLS_BIND_SYSTEM_SCOPE).
 * Database on and API off is the one wrong pair: sign-in, webhooks and every worker would see no rows, without an error.
 * The database check of /health and /ready then fails, so a deploy stops instead of going on blind.
 */
export function assertRlsSwitchesAgree(answer: unknown, bindsSystemScope: boolean): void {
  const value = (answer as Array<{ failClosed?: unknown }> | null | undefined)?.[0]?.failClosed;
  const failClosed = typeof value === "string" && ["on", "true", "1"].includes(value.toLowerCase());
  if (failClosed && !bindsSystemScope) {
    throw new Error("The database is fail-closed (app.rls_fail_closed) but RLS_BIND_SYSTEM_SCOPE is off");
  }
}
