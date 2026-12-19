// Standalone operator process. Never mount in a router, worker or tenant CLI.
// Shared policy imports load API configuration and initialize clients. This
// process needs neither runtime credentials nor the service signing key.
import { randomBytes, randomUUID } from "node:crypto";
if (require.main === module) {
  process.env.DOTENV_CONFIG_QUIET = "true";
  process.env.LOG_LEVEL = "silent";
  process.env.JWT_SECRET = randomBytes(48).toString("hex");
  process.env.DATABASE_URL = "postgresql://disabled@127.0.0.1:1/disabled";
  process.env.REDIS_URL = "redis://127.0.0.1:1";
}
import { PrismaClient, type Prisma } from "@prisma/client";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { issuerTarget } from "../modules/marketplace/authority-target";

const mode = z.enum(["deny", "require-approval"]);
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("inspect"), target: issuerTarget }),
  z.strictObject({ action: z.literal("revoke"), tenantId: issuerTarget.shape.tenantId, bindingId: z.string().uuid() }),
  z.strictObject({
    action: z.literal("issue"), target: issuerTarget, previous: z.string().uuid().nullable(),
    sourceRevision: z.string().regex(/^[0-9a-f]{64}$/), role: z.string().min(1),
    githubId: z.number().int().safe().positive(), baseline: mode, restriction: mode,
  }),
]);

type Transaction = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
const refuse = () => new Error("MCP issuer refused");

export async function manageBinding(transaction: Transaction, input: unknown) {
  const command = request.parse(input);
  const tenantId = command.action === "revoke" ? command.tenantId : command.target.tenantId;
  const scoped: Transaction = fn => transaction(async tx => {
    const [role] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT current_user = 'aicos_mcp_issuer' AND session_user = current_user AND NOT rolsuper AND NOT rolbypassrls AS ok
      FROM pg_roles WHERE rolname = current_user`;
    if (!role?.ok) throw refuse();
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    return fn(tx);
  });

  // Retain an expired tombstone with a fresh id. An earlier request cannot
  // recreate a revoked grant, even if verification was still in flight.
  if (command.action === "revoke") {
    return scoped(async tx => {
      const id = randomUUID();
      const result = await tx.mcpBinding.updateMany({
        where: { tenantId, id: command.bindingId },
        data: { id, expiresAt: new Date(0), baseline: "deny", restriction: "deny" },
      });
      if (result.count !== 1) throw refuse();
      return { id };
    });
  }
  // Revocation above must work without decryption keys or provider access.
  const { observeMcpTarget } = await import("../modules/marketplace/tool-authority");
  const { target } = command;
  const { companyId, ...key } = target;
  const observed = await scoped(async tx => {
    const sourceRevision = await observeMcpTarget(tx, target);
    const { role } = await tx.agent.findFirstOrThrow({ where: { id: key.agentId, companyId }, select: { role: true } });
    const prior = await tx.mcpBinding.findFirst({ where: key, select: { id: true } });
    const previous = prior?.id ?? null;
    if (command.action === "inspect") return { sourceRevision, role, previous };
    if (command.sourceRevision !== sourceRevision || command.role !== role || command.previous !== previous) throw refuse();
    const install = await tx.tenantConnector.findFirstOrThrow({
      where: { tenantId, id: key.installationId },
      select: {
        profile: true, scopes: true, audience: true, encryptedCredentials: true, connectorId: true,
        connector: { select: { mcpServerUrl: true, authMethod: true } },
      },
    });
    return { install };
  });
  if (!observed.install) return observed;
  if (command.action !== "issue" || !observed.install.encryptedCredentials.startsWith("v3:")) throw refuse();
  const { install } = observed;
  const { decrypt } = await import("../lib/encryption");
  const { connectorAad } = await import("../modules/marketplace/connector-lifecycle");
  const { githubSubject, githubRef } = await import("../modules/marketplace/github-subject");
  const credentials = JSON.parse(decrypt(install.encryptedCredentials, connectorAad(tenantId, install.connectorId, install.profile)));
  const providerAccountRef = await githubSubject(install, credentials);
  if (providerAccountRef !== githubRef(command.githubId)) throw refuse();

  // No network inside either snapshot. Reobserve the complete policy and
  // installation after proof, then compare-and-swap the exact prior binding.
  return scoped(async tx => {
    const { sourceRevision, baseline, restriction, previous } = command;
    if (await observeMcpTarget(tx, target) !== sourceRevision) throw refuse();
    const [{ expiresAt }] = await tx.$queryRaw<{ expiresAt: Date }[]>`SELECT clock_timestamp() + interval '5 minutes' AS "expiresAt"`;
    const data = { id: randomUUID(), providerAccountRef, sourceRevision, baseline, restriction, expiresAt };
    if (previous === null) await tx.mcpBinding.create({ data: { ...key, ...data }, select: { id: true } });
    else if ((await tx.mcpBinding.updateMany({ where: { ...key, id: previous }, data })).count !== 1) throw refuse();
    return { id: data.id, expiresAt };
  });
}

async function main() {
  const url = process.env.MCP_ISSUER_DATABASE_URL;
  if (!url) throw refuse();
  const parsed = new URL(url);
  if (parsed.username !== "aicos_mcp_issuer" || !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      parsed.searchParams.getAll("schema").some(schema => schema !== "public")) throw refuse();
  const db = new PrismaClient({ datasourceUrl: url });
  try {
    const result = await manageBinding(fn => db.$transaction(fn, { isolationLevel: "RepeatableRead" }),
      JSON.parse(readFileSync(0, "utf8")));
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    await db.$disconnect();
  }
}

if (require.main === module) {
  main().then(() => process.exit(0), () => {
    process.stderr.write("MCP issuer refused\n");
    process.exit(1);
  });
}
