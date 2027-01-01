import type { Prisma } from "@prisma/client";

/**
 * SOH-08: what an agent of this role may read. An item without a limit is for every role; one with a limit only for the roles
 * it names, letter for letter. Put it under `AND`, so that it cannot replace another condition.
 */
export const sharedWithRole = (role: string) =>
  ({ OR: [{ roleLimited: false }, { agentRoles: { has: role } }] }) satisfies Prisma.MemoryItemWhereInput;
