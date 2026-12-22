import { readFileSync } from "node:fs";
import type { Prisma, PrismaClient } from "@prisma/client";

/**
 * The throwaway DB owner installs the same NOLOGIN role and grants as an operator (packages/db/scripts/mcp-issuer-role.sql).
 * Test files run in parallel and share the role, so the setup holds a transaction lock.
 */
export async function installIssuerRole(db: PrismaClient): Promise<void> {
  const script = (name: string) => readFileSync(new URL("../../../../db/scripts/" + name, import.meta.url), "utf8");
  const setup = script("mcp-issuer-role.sql").replace(/^\\ir .*$/m, script("mcp-issuer-grants.sql"));
  if (!setup.includes("GRANT INSERT (tenant_id, binding_id")) throw new Error("Unexpected issuer grants");
  await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('test:mcp-issuer-role'))`;
    const [role] = await tx.$queryRaw`SELECT NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AS safe FROM pg_roles WHERE rolname = 'aicos_mcp_issuer'` as { safe: boolean }[];
    if (role && !role.safe) throw new Error("Unexpected existing issuer login");
    for (const sql of setup.replace(/--.*$/gm, "").split(";").map(s => s.trim())) {
      if (role && sql.startsWith("CREATE ROLE")) continue;
      if (sql && !["BEGIN", "COMMIT"].includes(sql)) await tx.$executeRawUnsafe(sql);
    }
  }, { maxWait: 20_000, timeout: 20_000 });
}

/** Transactions of the isolated issuer principal, as its own login would open them. */
export const issuerTransaction = (db: PrismaClient) => <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => db.$transaction(async tx => {
  await tx.$executeRaw`SET LOCAL SESSION AUTHORIZATION aicos_mcp_issuer`;
  return fn(tx);
}, { isolationLevel: "RepeatableRead" });
