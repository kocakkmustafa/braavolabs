/**
 * ENT-07 w — webhook credentials outside Company.config, sealed in `webhook_credentials`.
 *
 * Intake grants used to be plain text in `companies.config`, where every reader of the row gets them.
 * Here each one is sealed (AES-256-GCM, bound to tenant, company and slot) in a row of its own, whose
 * epoch the database raises on every set, rotation and revoke.
 *
 *  - WEBHOOK_CREDENTIAL_STORE (default OFF) decides where a NEW value is written: on, into the table.
 *  - What a company's config says decides where a value is READ: an entry `{ stored: true }` is only a
 *    pointer, the value is in the table. So turning the switch off again breaks no sender, an entry that
 *    has not moved keeps working, and a pointed-to entry never returns to plain text.
 *  - Pointer and row are written in one transaction, under the same compare-and-set as before and with
 *    the epoch that was read: of two rotations at once one wins, the other answers 409.
 *
 * Readers get a "view": the company with a config in which every pointer is replaced by its row, so the
 * pure functions of intake-source.ts and provider-signature.ts need not know about the table. A view is
 * never written back.
 */
import type { Prisma, WebhookCredential } from "@prisma/client";
import { prisma } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { configSwap, type ConfigRead } from "../company/config-swap";
import { GRANTS_KEY, INTAKE_SOURCES, isIntakeSourceId } from "./intake-source";
import { PROVIDER_SIGNATURES_KEY } from "./provider-signature";
import { openSealed, seal } from "./sealed-value";

export const webhookCredentialStoreEnabled = (): boolean => process.env.WEBHOOK_CREDENTIAL_STORE === "true";

export type CredentialKind = "intake_source" | "provider_signature";
const CONFIG_KEY: Record<CredentialKind, string> = {
  intake_source: GRANTS_KEY, provider_signature: PROVIDER_SIGNATURES_KEY,
};
const KINDS = Object.keys(CONFIG_KEY) as CredentialKind[];

type Company = { id: string; tenantId: string; config: unknown };
/** One stored value at one moment: any later set or revoke has another epoch. */
export type CredentialRef = { id: string; tenantId: string; epoch: bigint };
export type CredentialView<C> = {
  company: C;
  /** The table row behind a slot, undefined while its value is still in the config. */
  ref(kind: CredentialKind, slot: string): CredentialRef | undefined;
  /** The config points to a row that could not be read: nothing is active there. */
  missing: boolean;
  /** Whether a stored value cannot be opened (another ENCRYPTION_KEY). For the operator's report: it opens every one. */
  unopened(): boolean;
};
type ReadRows = (where: { tenantId: string; companyId: string }) => Promise<WebhookCredential[]>;

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
export const entriesOfKind = (config: unknown, kind: CredentialKind): Record<string, unknown> =>
  asRecord(asRecord(config)?.[CONFIG_KEY[kind]]) ?? {};
export const isPointer = (entry: unknown): boolean => asRecord(entry)?.stored === true;

/** What the ciphertext is bound to. The provider form is the one those values already had in the config, so they move as they are. */
export const credentialAad = (o: { id: string; tenantId: string }, kind: CredentialKind, slot: string): string =>
  `${o.tenantId}|${o.id}|${kind === "intake_source" ? "webhook-intake-source" : "webhook-provider-signature"}|${slot}`;

/** The entry a reader of the config would have found, made from the row. A grant is opened only when it is asked for. */
function entryFromRow(company: Company, row: WebhookCredential | undefined): Record<string, unknown> {
  if (!row) return {}; // pointer without a visible row: nothing is active (fail closed)
  const revoked = row.revokedAt ? { revokedBy: row.revokedBy ?? "", revokedAt: row.revokedAt.toISOString() } : {};
  const at = row.setAt.toISOString();
  if (row.kind === "provider_signature") return { ...(row.sealed ? { sealed: row.sealed } : {}), setBy: row.setBy, setAt: at, ...revoked };
  const entry: Record<string, unknown> = {
    ...(isIntakeSourceId(row.slot) ? { kind: INTAKE_SOURCES[row.slot].kind } : {}), grantedBy: row.setBy, grantedAt: at, ...revoked,
  };
  const { sealed } = row;
  if (sealed) {
    Object.defineProperty(entry, "secret", {
      enumerable: false, get: () => openSealed(sealed, company.tenantId, credentialAad(company, "intake_source", row.slot)),
    });
  }
  return entry;
}

/**
 * The company with its stored values in place. The table is read with the switch on (always, so the time
 * an answer takes does not tell whether a value is stored) or when the config points to it.
 */
export async function credentialView<C extends Company>(company: C, read?: ReadRows): Promise<CredentialView<C>> {
  const pointed = KINDS.some((kind) => Object.values(entriesOfKind(company.config, kind)).some(isPointer));
  if (!pointed && !webhookCredentialStoreEnabled()) return { company, ref: () => undefined, missing: false, unopened: () => false };
  // The policy of this table shows nothing without a bound tenant, also on the system-scoped /hooks path.
  // `await` inside the callback: a Prisma query starts when it is awaited, outside it would be unbound.
  const where = { tenantId: company.tenantId, companyId: company.id };
  const rows = await (read ? read(where) : runWithTenant(company.tenantId, async () => await prisma.webhookCredential.findMany({ where })));
  const rowOf = (kind: CredentialKind, slot: string) => rows.find((r) => r.kind === kind && r.slot === slot);
  const config: Record<string, unknown> = { ...(asRecord(company.config) ?? {}) };
  for (const kind of KINDS) {
    const entries = entriesOfKind(company.config, kind);
    if (!Object.values(entries).some(isPointer)) continue;
    config[CONFIG_KEY[kind]] = Object.fromEntries(Object.entries(entries)
      .map(([slot, e]) => [slot, isPointer(e) ? entryFromRow(company, rowOf(kind, slot)) : e]));
  }
  return {
    company: { ...company, config },
    missing: KINDS.some((kind) => Object.entries(entriesOfKind(company.config, kind)).some(([slot, e]) => isPointer(e) && !rowOf(kind, slot))),
    unopened: () => KINDS.some((kind) => Object.entries(entriesOfKind(company.config, kind)).some(([slot, e]) => {
      const sealed = isPointer(e) ? rowOf(kind, slot)?.sealed : undefined;
      return typeof sealed === "string" && openSealed(sealed, company.tenantId, credentialAad(company, kind, slot)) === undefined;
    })),
    ref: (kind, slot) => {
      const row = isPointer(entriesOfKind(company.config, kind)[slot]) ? rowOf(kind, slot) : undefined;
      return row ? { id: row.id, tenantId: row.tenantId, epoch: row.epoch } : undefined;
    },
  };
}

/** False once the value was rotated or revoked after `ref` was read. */
export async function credentialIsCurrent(ref: CredentialRef): Promise<boolean> {
  const row = await runWithTenant(ref.tenantId, async () => await prisma.webhookCredential.findFirst({
    where: { id: ref.id, tenantId: ref.tenantId, epoch: ref.epoch, revokedAt: null }, select: { id: true },
  }));
  return row !== null;
}

/** Whether a new value for this slot goes into the table. */
export const goesToStore = (config: unknown, kind: CredentialKind, slot: string): boolean =>
  webhookCredentialStoreEnabled() || isPointer(entriesOfKind(config, kind)[slot]);

/** The config with a pointer in the slot (and `dropped` removed). */
export function withPointer(config: unknown, kind: CredentialKind, slot: string, dropped?: string): Record<string, unknown> {
  const entries = { ...entriesOfKind(config, kind) };
  if (dropped !== undefined) delete entries[dropped];
  return { ...(asRecord(config) ?? {}), [CONFIG_KEY[kind]]: { ...entries, [slot]: { stored: true } } };
}

/**
 * Seals `value` into the slot's row and points the config at it. False when the company or the row changed
 * since they were read. Call inside a transaction bound to the company's tenant; on false, roll it back.
 */
export async function storeCredential(
  tx: Prisma.TransactionClient, company: ConfigRead, kind: CredentialKind, slot: string, value: string, actor: string,
  opts: { config?: Record<string, unknown>; sealed?: string } = {},
): Promise<boolean> {
  const at = { tenantId: company.tenantId, companyId: company.id, kind, slot };
  // The company row first: it also puts two first writes of one slot in order.
  const swapped = await tx.company.updateMany(configSwap(company, opts.config ?? withPointer(company.config, kind, slot)));
  if (swapped.count !== 1) return false;
  const sealed = opts.sealed ?? seal(value, company.tenantId, credentialAad(company, kind, slot));
  const row = await tx.webhookCredential.findFirst({ where: at, select: { id: true, epoch: true } });
  if (!row) {
    await tx.webhookCredential.create({ data: { ...at, sealed, setBy: actor } });
    return true;
  }
  const written = await tx.webhookCredential.updateMany({ where: { id: row.id, ...at, epoch: row.epoch }, data: { sealed, setBy: actor } });
  return written.count === 1;
}

/** Destroys the stored value. False when it was changed since `ref` was read. */
export async function revokeStored(
  tx: Prisma.TransactionClient, company: ConfigRead, ref: CredentialRef, actor: string,
): Promise<boolean> {
  const swapped = await tx.company.updateMany(configSwap(company, asRecord(company.config) ?? {}));
  if (swapped.count !== 1) return false;
  const written = await tx.webhookCredential.updateMany({
    where: { id: ref.id, tenantId: ref.tenantId, companyId: company.id, epoch: ref.epoch, revokedAt: null },
    data: { sealed: null, revokedBy: actor },
  });
  return written.count === 1;
}
