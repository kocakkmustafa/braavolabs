import type { Prisma } from "@prisma/client";

// Only in the creating transaction and immediately before run.create.
// The runs INSERT trigger checks and clears this transaction-local marker.
export async function markManualMcpStart(tx: Prisma.TransactionClient, userId: string) {
  if (!userId) throw new Error("Missing MCP initiator");
  await tx.$queryRaw`SELECT set_config('app.mcp_initiator', ${userId}, true)`;
}
