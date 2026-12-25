/** PostgreSQL ended this transaction so that another could go on (deadlock or write conflict): nothing of it was written. */
export function endedByDatabase(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string }; message?: string } | null | undefined;
  if (e?.code === "P2034") return true;
  if (e?.code === "P2010") return e.meta?.code === "40001" || e.meta?.code === "40P01";
  // A model query that meets a deadlock has no code of its own in Prisma 5, only the text of the database.
  return e?.code === undefined && typeof e?.message === "string" && /code: "40(P01|001)"/.test(e.message);
}

/** Runs a transaction again when the database ended it, twice at most. Only for one whose callback does nothing outside of it. */
export async function againIfEnded<T>(transaction: () => Promise<T>): Promise<T> {
  for (let left = 2; ; left--) {
    try {
      return await transaction();
    } catch (err) {
      if (left === 0 || !endedByDatabase(err)) throw err;
    }
  }
}
