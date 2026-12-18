import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";

// Read only when a candidate exists. Paid reservations already read this clock
// inside their transaction and must not open another one here.
export async function grantClock(): Promise<Date> {
  return tenantTx(grantClockIn);
}

export async function grantClockIn(tx: Prisma.TransactionClient): Promise<Date> {
  const [row] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
  return row.now;
}
