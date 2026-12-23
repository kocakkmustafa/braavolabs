/**
 * OTO-09 (5) / ENT-07 (5) — who inside one source may start a pipeline.
 *
 * A verified delivery proves its source (a grant or the provider's signature), not that this person may
 * open work. A row of `webhook_sender_grants` is the tenant's consent, given by an admin, that ONE sender
 * of ONE source may start ONE pipeline. It is consent, never proof: the sender's identity must already be
 * proven by the source (issue and chat) or by the message itself (e-mail, email-origin.ts).
 *
 * WEBHOOK_SENDER_GRANTS (default OFF, only together with TRIGGER_ORIGIN_GATE): every issue and chat
 * pipeline then needs a delivery that proves its source (never the company secret) and a live row for the sender, or for "*" = everyone this source verifies. That one
 * rule has no hidden default: without a row nothing starts. E-mail always needs a row for the address
 * itself, whatever this switch says, and knows no "*".
 *
 * The address or account id is kept as a keyed hash (HMAC, key derived per tenant from ENCRYPTION_KEY)
 * for the lookup and sealed for the admin's list; taking the consent back destroys the sealed value.
 */
import crypto from "crypto";
import { prisma } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { isIntakeSourceId, type IntakeSourceId } from "./intake-source";
import { openSealed, seal } from "./sealed-value";
import { triggerOriginGateEnabled } from "./trigger-origin";

export const senderGrantsEnabled = (): boolean =>
  process.env.WEBHOOK_SENDER_GRANTS === "true" && triggerOriginGateEnabled();

export type SenderSource = IntakeSourceId | "email";
export const isSenderSource = (v: unknown): v is SenderSource => v === "email" || isIntakeSourceId(v);
export const ANY_SENDER = "*";

const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

/** How each source writes its people. HubSpot names no person in a ticket event: only "*" fits. */
const SENDER_FORM: Record<SenderSource, RegExp | null> = {
  email: EMAIL,
  github: /^\d{1,20}$/, // the account id: a login can be given up and taken by somebody else
  jira: /^[a-z0-9:_-]{5,128}$/i,
  slack: /^T[A-Z0-9]{5,20}:[UW][A-Z0-9]{5,20}$/, // workspace:user
  twilio: /^(?:[a-z]{2,20}:)?\+\d{5,15}$/, // +E.164, also whatsapp:+E.164
  intercom: /^[a-z0-9-]{5,64}$/i,
  hubspot: null,
};

/** The form that is hashed, or undefined when it cannot be a sender of this source. */
export function normalizeSender(source: SenderSource, input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  const v = input.trim();
  if (v === ANY_SENDER) return source === "email" ? undefined : v;
  const form = SENDER_FORM[source];
  const value = source === "email" ? v.toLowerCase() : v;
  return form?.test(value) ? value : undefined;
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : undefined);

/** The person a verified issue or chat body names, in the provider's own form; undefined when it names none. */
export function senderOfPayload(source: IntakeSourceId, body: unknown): string | undefined {
  const b = asRecord(body);
  if (!b) return undefined;
  const at = (...path: string[]) => str(path.slice(0, -1).reduce<Record<string, unknown> | undefined>((o, k) => asRecord(o?.[k]), b)?.[path.at(-1)!]);
  const raw = (() => {
    switch (source) {
      case "github": return at("sender", "id");
      case "jira": return at("user", "accountId") ?? at("comment", "updateAuthor", "accountId") ?? at("comment", "author", "accountId");
      case "slack": {
        const team = at("team_id");
        const user = at("event", "user");
        return team && user ? `${team}:${user}` : undefined;
      }
      case "twilio": return at("From");
      case "intercom": {
        // `source` is who opened the conversation; in every later event the newest part names who acted.
        if (/^conversation\.(?:[a-z_]+\.)*created$/.test(at("topic") ?? "")) return at("data", "item", "source", "author", "id");
        const parts = asRecord(asRecord(asRecord(b.data)?.item)?.conversation_parts)?.conversation_parts;
        const newest = Array.isArray(parts) ? asRecord(parts.at(-1)) : undefined;
        return str(asRecord(newest?.author)?.id);
      }
      case "hubspot": return undefined;
    }
  })();
  const sender = normalizeSender(source, raw);
  return sender === ANY_SENDER ? undefined : sender;
}

export function senderHash(tenantId: string, source: SenderSource, sender: string): string {
  const master = process.env.ENCRYPTION_KEY;
  if (!master || master.length < 32) throw new Error("ENCRYPTION_KEY must be at least 32 characters");
  const key = Buffer.from(crypto.hkdfSync("sha256", master, tenantId, "braavolabs-webhook-sender-hash-v1", 32));
  return crypto.createHmac("sha256", key).update(`${source}\n${sender}`).digest("hex");
}

const aad = (tenantId: string, pipelineId: string) => `${tenantId}|${pipelineId}|webhook-sender-grant`;
export const sealSender = (tenantId: string, pipelineId: string, source: SenderSource, sender: string) =>
  seal(`${source}\n${sender}`, tenantId, aad(tenantId, pipelineId));

/** Source and sender of a live row, for the admin's list; null when it cannot be opened. */
export function openSender(row: { tenantId: string; pipelineId: string; senderSealed: string | null }): { source: string; sender: string } | null {
  const plain = row.senderSealed ? openSealed(row.senderSealed, row.tenantId, aad(row.tenantId, row.pipelineId)) : undefined;
  const cut = plain?.indexOf("\n") ?? -1;
  return plain && cut > 0 ? { source: plain.slice(0, cut), sender: plain.slice(cut + 1) } : null;
}

/** Whether a live consent covers this sender on this pipeline. An unnamed sender is covered only by "*". */
export async function senderMayStart(p: { tenantId: string; pipelineId: string; source: SenderSource; sender: string | undefined }): Promise<boolean> {
  const senders = [p.sender, p.source === "email" ? undefined : ANY_SENDER].filter((s): s is string => s !== undefined);
  if (senders.length === 0) return false;
  const row = await runWithTenant(p.tenantId, async () => await prisma.webhookSenderGrant.findFirst({
    where: {
      tenantId: p.tenantId, pipelineId: p.pipelineId, revokedAt: null,
      senderHash: { in: senders.map((s) => senderHash(p.tenantId, p.source, s)) },
    },
    select: { id: true },
  }));
  return row !== null;
}
