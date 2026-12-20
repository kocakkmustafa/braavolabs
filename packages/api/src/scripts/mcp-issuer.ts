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

// Operator provenance. The operator must be designated for the tenant by the
// database owner and not revoked. grantRef names the approval record for this
// exact grant or revocation and is unique per tenant in the append-only ledger.
// Neither is a credential.
const operator = z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/);
const grantRef = z.string().regex(/^[A-Z0-9][A-Z0-9._:/-]{2,79}$/);
const mode = z.enum(["deny", "require-approval"]);
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("inspect"), target: issuerTarget }),
  z.strictObject({
    action: z.literal("revoke"), tenantId: issuerTarget.shape.tenantId, bindingId: z.string().uuid(), operator, grantRef,
  }),
  z.strictObject({
    action: z.literal("issue"), target: issuerTarget, previous: z.string().uuid().nullable(),
    sourceRevision: z.string().regex(/^[0-9a-f]{64}$/), role: z.string().min(1),
    githubId: z.number().int().safe().positive(), baseline: mode, restriction: mode,
    operator, grantRef,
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

  const designated = async (tx: Prisma.TransactionClient) => {
    if (command.action === "inspect" || !await tx.mcpIssuerOperator.findFirst({
      where: { tenantId, id: command.operator, revokedAt: null }, select: { id: true },
    })) throw refuse();
  };

  // Retain an expired tombstone with a fresh id. An earlier request cannot
  // recreate a revoked grant, even if verification was still in flight.
  if (command.action === "revoke") {
    return scoped(async tx => {
      await designated(tx);
      const id = randomUUID();
      const prior = await tx.mcpBinding.findFirst({
        where: { tenantId, id: command.bindingId },
        select: { accountId: true, agentId: true, installationId: true, toolName: true },
      });
      if (!prior) throw refuse();
      const expiresAt = new Date(0);
      // The ledger stamps database time. The tombstone carries the revocation's provenance.
      const { recordedAt } = await tx.mcpBindingGrant.create({ data: {
        tenantId, bindingId: id, previousId: command.bindingId, action: "revoke", ...prior, expiresAt,
        baseline: "deny", restriction: "deny", operatorId: command.operator, grantRef: command.grantRef,
      }, select: { recordedAt: true } });
      const result = await tx.mcpBinding.updateMany({
        where: { tenantId, id: command.bindingId },
        data: { id, expiresAt, baseline: "deny", restriction: "deny",
          grantedBy: command.operator, grantRef: command.grantRef, grantedAt: recordedAt },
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
    const prior = await tx.mcpBinding.findFirst({ where: key, select: { id: true, grantedBy: true, grantRef: true, grantedAt: true } });
    const previous = prior?.id ?? null;
    if (command.action === "inspect") {
      return { sourceRevision, role, previous, prior: prior && { grantedBy: prior.grantedBy, grantRef: prior.grantRef, grantedAt: prior.grantedAt } };
    }
    if (command.sourceRevision !== sourceRevision || command.role !== role || command.previous !== previous) throw refuse();
    // Refuse an undesignated operator before any decryption or provider call.
    await designated(tx);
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
    await designated(tx);
    if (await observeMcpTarget(tx, target) !== sourceRevision) throw refuse();
    const [{ expiresAt }] = await tx.$queryRaw<{ expiresAt: Date }[]>`
      SELECT clock_timestamp() + interval '5 minutes' AS "expiresAt"`;
    const id = randomUUID();
    // Same transaction, ledger first: a duplicate grantRef anywhere in the tenant
    // aborts the binding, and the binding carries the ledger's database time.
    const { recordedAt: grantedAt } = await tx.mcpBindingGrant.create({ data: {
      bindingId: id, previousId: previous, action: "issue", ...key, sourceRevision, providerAccountRef,
      baseline, restriction, expiresAt, operatorId: command.operator, grantRef: command.grantRef,
    }, select: { recordedAt: true } });
    const data = {
      id, providerAccountRef, sourceRevision, baseline, restriction, expiresAt,
      grantedBy: command.operator, grantRef: command.grantRef, grantedAt,
    };
    if (previous === null) await tx.mcpBinding.create({ data: { ...key, ...data }, select: { id: true } });
    else if ((await tx.mcpBinding.updateMany({ where: { ...key, id: previous }, data })).count !== 1) throw refuse();
    return { id, expiresAt };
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
