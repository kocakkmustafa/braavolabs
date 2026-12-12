import type { Prisma, PrismaClient } from "@prisma/client";

/**
 * Database handle every memory function takes as a REQUIRED argument. API
 * callers pass the `tx` from `tenantTx(...)` so the query runs on the connection that has `app.tenant_id` bound (RLS second line of defence).
 * The package has no client of its own: nothing can run without a bound handle.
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
