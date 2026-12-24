import { Prisma } from "@prisma/client";

/** The row as it was read; `config` is what the new value was merged onto. */
export type ConfigRead = { id: string; tenantId: string; updatedAt: Date; config: unknown };

/**
 * Compare-and-set on Company.config that also holds within one millisecond (ENT-07 gap 10).
 *
 * `updatedAt` alone is too coarse: two writers that read the same row and write in the same
 * millisecond both pass it, and one change is lost. Comparing the config that was read catches the
 * other writer; moving `updatedAt` at least 1 ms forward makes a writer that read the old row lose
 * its own `updatedAt` comparison, also when that writer compares nothing else.
 *
 * Every writer of Company.config uses this (company PATCH, budget, model mode, webhook secrets, deploy probes).
 */
export function configSwap(read: ConfigRead, config: Record<string, unknown>) {
  return {
    where: {
      id: read.id, tenantId: read.tenantId, updatedAt: read.updatedAt,
      config: { equals: read.config === null ? Prisma.JsonNull : (read.config as Prisma.InputJsonValue) },
    },
    data: { config: config as Prisma.InputJsonValue, updatedAt: new Date(Math.max(Date.now(), read.updatedAt.getTime() + 1)) },
  };
}
