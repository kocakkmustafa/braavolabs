import { Prisma, PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

/**
 * Database handle every memory function accepts as an OPTIONAL trailing
 * argument. API callers pass the `tx` from `tenantTx(...)` so the query runs on
 * the connection that has `app.tenant_id` bound (RLS second line of defence).
 * Omitted → this package's own client (legacy behaviour, no RLS binding).
 *
 * The package never touches a supplied handle after the call returns, so a
 * transaction client is safe to pass.
 */
export type MemoryDb = Prisma.TransactionClient | PrismaClient;

/** Requires a non-empty tenantId; every memory entry point calls this first. */
export function assertTenantId(fn: string, tenantId: unknown): asserts tenantId is string {
  if (!tenantId || typeof tenantId !== "string") {
    throw new Error(`${fn}: tenantId is required`);
  }
}

/** Input shape of the object-style entry points: caller input + mandatory tenant. */
export type TenantScoped<T> = T & { tenantId: string };
