/**
 * Restore runbook step: re-apply account erasures after restoring a backup.
 *
 *   node dist/scripts/reapply-erasures.js [--ledger <path-to-erasure-ledger.jsonl>] [--dry-run]
 *
 * Run once against the restored database BEFORE it serves traffic. The ledger
 * (ERASURE_LEDGER_PATH, kept outside database backups) supplies tombstones
 * written after the backup point. Prints counts only — never ids or rows.
 * --dry-run validates the ledger and exits without touching the database.
 *
 * Connection: MIGRATE_DATABASE_URL (the schema-owner role) is required. The
 * restricted runtime role cannot delete tenant rows outside a bound tenant
 * (row-level security on `tenants`), so with DATABASE_URL the delete would
 * match nothing and erased accounts would stay. The script opens its own
 * client from that variable (name only; the value is never printed) and stops
 * with an explicit error when it is missing.
 */
import { PrismaClient } from "@prisma/client";
import { readFile } from "node:fs/promises";
import { parseLedger, reapplyErasures } from "../modules/user/erasure-tombstones";

export function parseArgs(argv: string[]): { ledger?: string; dryRun: boolean } {
  const out: { ledger?: string; dryRun: boolean } = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--ledger" && argv[i + 1]) out.ledger = argv[++i];
    else if (argv[i] === "--dry-run") out.dryRun = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return out;
}

export function ownerClient(env: NodeJS.ProcessEnv = process.env): PrismaClient {
  const url = env.MIGRATE_DATABASE_URL;
  if (!url) throw new Error("MIGRATE_DATABASE_URL (schema-owner connection) is required to re-apply erasures");
  return new PrismaClient({ datasources: { db: { url } } });
}

export async function main(argv: string[]): Promise<Record<string, unknown>> {
  const args = parseArgs(argv);
  const ledger = args.ledger ? parseLedger(await readFile(args.ledger, "utf8")) : [];
  if (args.dryRun) return { dryRun: true, ledgerTombstones: ledger.length };
  const client = ownerClient();
  try {
    return { dryRun: false, ...(await reapplyErasures({ ledger, client })) };
  } finally {
    await client.$disconnect();
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((result) => { process.stdout.write(JSON.stringify(result) + "\n"); process.exit(0); })
    .catch((error: unknown) => {
      process.stderr.write(`reapply-erasures failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
      process.exit(1);
    });
}
