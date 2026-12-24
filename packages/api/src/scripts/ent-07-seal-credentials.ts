/**
 * ENT-07: moves the webhook credentials that are still in Company.config into `webhook_credentials`.
 * Runbook: docs/ent-07-activation.md.
 *
 *   node dist/scripts/ent-07-seal-credentials.js              # dry run: counts only, writes nothing
 *   node dist/scripts/ent-07-seal-credentials.js --execute    # needs WEBHOOK_CREDENTIAL_STORE=true
 *   ... --company <id>                                        # one company only, for a first small step
 *
 * One credential per transaction: seal it, write its row, read the row back and open it, compare with the
 * value in the config, and only then replace the config entry by a pointer. If anything differs or the
 * company changed meanwhile, that transaction is rolled back and the entry stays as it was. So the script
 * can stop at any point and be run again; an entry already moved is skipped.
 *
 * What is removed from Company.config: the `secret` of an active intake grant and the `sealed` value of an
 * active provider credential, each only after the check above. Revoked entries hold no value and stay.
 * The company-wide `webhookSecret` is not part of this and stays where it is.
 *
 * Output: counts and company ids. Never a value.
 */
import { prisma, tenantTx } from "../lib/db";
import { runWithTenant, runWithoutTenant } from "../lib/tenant-context";
import {
  credentialAad, entriesOfKind, isPointer, storeCredential, webhookCredentialStoreEnabled, type CredentialKind,
} from "../modules/webhook/credential-store";
import { activeSourceSecret, isIntakeSourceId } from "../modules/webhook/intake-source";
import { openSealed } from "../modules/webhook/sealed-value";
import { holdTenant } from "../modules/telegram/ownership";

const KINDS: readonly CredentialKind[] = ["intake_source", "provider_signature"];
const BATCH = 200;

type Company = { id: string; tenantId: string; config: unknown; updatedAt: Date };
type Entry = { value: string; sealed?: string; actor: string };
export type SealReport = { companies: number; found: number; moved: number; unreadable: string[]; changed: string[] };

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** The live value of a slot that is still in the config; null when it is there but cannot be opened. */
function liveEntry(company: Company, kind: CredentialKind, slot: string): Entry | null | undefined {
  const e = entriesOfKind(company.config, kind)[slot] as Record<string, unknown> | null;
  if (e === null || typeof e !== "object" || isPointer(e) || e.revokedAt !== undefined) return undefined;
  if (kind === "intake_source") {
    const value = isIntakeSourceId(slot) ? activeSourceSecret(company.config, slot) : undefined;
    return value ? { value, actor: text(e.grantedBy) ?? "unknown" } : undefined;
  }
  const sealed = text(e.sealed);
  if (!sealed) return undefined;
  const value = openSealed(sealed, company.tenantId, credentialAad(company, kind, slot));
  return value === undefined ? null : { value, sealed, actor: text(e.setBy) ?? "unknown" };
}

class NotMoved extends Error {}

async function move(company: Company, kind: CredentialKind, slot: string, entry: Entry): Promise<boolean> {
  try {
    await runWithTenant(company.tenantId, () => tenantTx(async (tx) => {
      await holdTenant(tx, company.tenantId); // before the company, as every writer of it does
      if (!await storeCredential(tx, company, kind, slot, entry.value, entry.actor, { sealed: entry.sealed })) throw new NotMoved();
      const row = await tx.webhookCredential.findFirst({
        where: { tenantId: company.tenantId, companyId: company.id, kind, slot, revokedAt: null }, select: { sealed: true },
      });
      const back = row?.sealed ? openSealed(row.sealed, company.tenantId, credentialAad(company, kind, slot)) : undefined;
      if (back !== entry.value) throw new NotMoved();
      await tx.activityLog.create({ data: {
        tenantId: company.tenantId, actor: "operator", action: "webhook.credential.sealed", resource: "company", resourceId: company.id,
        details: { kind, slot },
      } });
    }));
    return true;
  } catch (err) {
    if (err instanceof NotMoved) return false;
    throw err;
  }
}

export async function sealCredentials(execute: boolean, only?: string): Promise<SealReport> {
  if (execute && !webhookCredentialStoreEnabled()) throw new Error("WEBHOOK_CREDENTIAL_STORE is not true: nothing was moved");
  const report: SealReport = { companies: 0, found: 0, moved: 0, unreadable: [], changed: [] };
  let after = "";
  for (;;) {
    // `await` inside: a Prisma query starts when it is awaited, and must start in this context.
    const page = await runWithoutTenant("maintenance:ent-07-seal", async () => await prisma.company.findMany({
      where: { id: only ?? { gt: after } }, orderBy: { id: "asc" }, take: BATCH, select: { id: true, tenantId: true, config: true },
    }));
    for (const listed of page) {
      let live = 0;
      for (const kind of KINDS) {
        for (const slot of Object.keys(entriesOfKind(listed.config, kind))) {
          // Read again for every slot: the move before it changed the row.
          const company = await runWithTenant(listed.tenantId, async () => await prisma.company.findFirst({
            where: { id: listed.id, tenantId: listed.tenantId }, select: { id: true, tenantId: true, config: true, updatedAt: true },
          }));
          const entry = company ? liveEntry(company, kind, slot) : undefined;
          if (!company || entry === undefined) continue;
          live++;
          if (entry === null) report.unreadable.push(`${listed.id} ${slot}`);
          else if (execute) {
            if (await move(company, kind, slot, entry)) report.moved++;
            else report.changed.push(`${listed.id} ${slot}`);
          }
        }
      }
      report.found += live;
      if (live > 0) report.companies++;
    }
    if (only !== undefined || page.length < BATCH) return report;
    after = page[page.length - 1].id;
  }
}

export function renderSealReport(r: SealReport, execute: boolean): string {
  return [
    execute ? "webhook credentials moved into webhook_credentials" : "dry run: nothing was written",
    `companies with credentials in the config: ${r.companies} · credentials: ${r.found} · moved: ${r.moved}`,
    ...(r.unreadable.length ? [`cannot be opened, left as they are: ${r.unreadable.join(", ")}`] : []),
    ...(r.changed.length ? [`changed meanwhile, run again: ${r.changed.join(", ")}`] : []),
  ].join("\n");
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const execute = args.includes("--execute");
  const at = args.indexOf("--company");
  const only = at < 0 ? undefined : args[at + 1];
  const rest = args.filter((a, i) => a !== "--execute" && (at < 0 || (i !== at && i !== at + 1)));
  const run = rest.length > 0 || (at >= 0 && (!only || only.startsWith("--")))
    ? Promise.reject(new Error("Usage: ent-07-seal-credentials [--execute] [--company <id>]"))
    : sealCredentials(execute, only);
  run.then((r) => {
    process.stdout.write(`${renderSealReport(r, execute)}\n`);
    process.exitCode = r.unreadable.length + r.changed.length > 0 ? 2 : 0;
  }).catch((err: unknown) => {
    // Driver messages can name the host and user: only the class is printed for those.
    const own = err instanceof Error && err.constructor === Error;
    process.stderr.write(`${own ? err.message : `failed (${err instanceof Error ? err.constructor.name : "unknown"})`}\n`);
    process.exitCode = 1;
  }).finally(() => prisma.$disconnect());
}
