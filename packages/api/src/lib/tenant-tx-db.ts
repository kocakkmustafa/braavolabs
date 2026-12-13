import { tenantTx } from "./db";

/**
 * `db`-shaped adapter over `tenantTx` for functions that take an injectable `db`
 * with `$transaction` (the test seam of run/chat.ts `postChat` and
 * run/chat-reply.ts `recordAssistantReply`).
 *
 * Passing the exported `prisma` there ran the multi-statement unit on the
 * EXTENDED client: its `tx` re-wraps every operation (and, with
 * RLS_BIND_SYSTEM_SCOPE on, re-dispatches each one into its own transaction,
 * splitting the unit). `tenantTx` runs the whole unit on ONE connection with the
 * tenant (or, on an explicitly system-scoped path, the system scope) bound
 * once. Behaviour with the flag off is unchanged (BRA-204 F2/F3).
 */
export const tenantTxDb = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $transaction: <T>(fn: (tx: any) => Promise<T>): Promise<T> => tenantTx(fn),
};
