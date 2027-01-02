/**
 * Email adapter for account and contact mail. The mail service behind it is a setting (email-providers.ts).
 */

import { logger } from "../lib/logger";
import { env } from "../config/env";
import {
  getOutboundLegalConfig,
  isOutboundFeatureEnabled,
  legalConfigMissingError,
  missingEmailLegalConfig,
} from "../lib/outbound-gates";
import { buildUnsubscribeUrl } from "../lib/unsubscribe-token";
import { appendLegalFooter } from "../lib/outbound-footer";
import { getToolCallContext } from "../lib/tool-call-context";
import { accountMailProviderName, deliver, emailProvider, emailProviderName, EmailSendError } from "./email-providers";
import { googleMailSetup, sendThroughGoogle } from "./google-mail";

// Warn-once latch for the dev/no-key no-op path, so local logs aren't
// spammed on every send attempt.
let warnedEmailDisabled = false;

/**
 * Every mail has a kind, and this table alone decides which way it takes. Account mail is written by us and goes to the
 * holder of an account; contact mail is written by a customer or an agent and goes to somebody else. Contact mail never
 * leaves through the account sender: no setting, retry or failure changes the way.
 */
const MAIL_KINDS = {
  welcome: "account", verify: "account", reset: "account", connect: "account", "second-step": "account",
  contact: "contact",
} as const;
export type AccountMailKind = Exclude<keyof typeof MAIL_KINDS, "contact">;

interface Mail {
  to: string;
  subject: string;
  body: string;
}

interface AccountEmail extends Mail {
  kind: AccountMailKind;
  /** Token-bearing links stay untracked. */
  tracking: false;
  /** How long a silent provider is waited for. */
  timeoutMs?: number;
  /** Google only: runs when the mail has its place in the day and goes out next. When it fails, nothing is sent. */
  beforeSend?: () => Promise<unknown>;
  outbound?: never;
  from?: never;
  replyTo?: never;
}

interface ContactEmail extends Mail {
  kind: "contact";
  from?: string;
  replyTo?: string;
  tracking?: boolean;
  /**
   * The workspace that writes. Adds List-Unsubscribe / List-Unsubscribe-Post headers and refuses
   * the send with LEGAL_CONFIG_MISSING while the legal config is incomplete.
   */
  outbound: { tenantId: string };
  timeoutMs?: never;
  beforeSend?: never;
}

export type SendEmailParams = AccountEmail | ContactEmail;

/** Again at run time, for callers that the compiler did not check. Returns whether it is account mail. */
function checkedKind(params: SendEmailParams): boolean {
  const kind: unknown = params.kind;
  if (typeof kind !== "string" || !Object.hasOwn(MAIL_KINDS, kind)) {
    logger.error("Mail refused: it has no known kind");
    throw new EmailSendError("no_kind", "Mail refused: it has no known kind");
  }
  const account = MAIL_KINDS[kind as keyof typeof MAIL_KINDS] === "account";
  if (account ? params.outbound !== undefined : !params.outbound?.tenantId) {
    logger.error({ kind }, "Mail refused: contact mail belongs to a workspace, account mail never does");
    throw new EmailSendError("wrong_kind", "Mail refused: its kind does not fit its sender");
  }
  if (account && getToolCallContext()) {
    logger.error({ kind }, "Account mail refused: an agent's tool asked for it");
    throw new EmailSendError("agent_call", "Account mail refused: an agent's tool asked for it");
  }
  return account;
}

/** RFC 8058 one-click headers for an outbound message, or a fail-closed refusal. */
function outboundHeaders(tenantId: string, to: string): Record<string, string> {
  const missing = missingEmailLegalConfig(getOutboundLegalConfig());
  const url = missing.length === 0 ? buildUnsubscribeUrl(tenantId, to) : null;
  if (missing.length > 0 || !url) {
    logger.warn(
      { missing: url ? missing : [...missing, "https API_PUBLIC_URL"] },
      "Outbound email refused — legal config incomplete (LEGAL_CONFIG_MISSING)",
    );
    throw legalConfigMissingError();
  }
  return {
    "List-Unsubscribe": `<${url}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

/**
 * Without its key a provider sends nothing. In production a missing key must surface as a FAILURE, not a fake
 * success — otherwise verification / reset / welcome emails silently vanish while every caller believes they were
 * delivered. (OFFLINE_MODE is the one sanctioned exception: air-gapped self-hosted deployments deliberately skip
 * outbound SaaS calls.) Development / offline mode logs instead of sending (warn once).
 */
function withoutKey(params: SendEmailParams, setting: string): { messageId: string } {
  if (env.NODE_ENV === "production" && !env.OFFLINE_MODE) {
    logger.error(`EMAIL DISABLED — ${setting} is not set in production; refusing to fake a successful send`);
    throw new EmailSendError("no_key", `EMAIL DISABLED: ${setting} is not configured`);
  }
  if (!warnedEmailDisabled) {
    warnedEmailDisabled = true;
    logger.warn(`EMAIL DISABLED — ${setting} not set; emails will be logged instead of sent`);
  }
  logger.info(
    // Offline production keeps addresses and names out of the log as well.
    env.NODE_ENV === "production" ? {} : { to: params.to, subject: params.subject },
    `Email would be sent (${setting} not set)`,
  );
  return { messageId: `dev_${Date.now()}` };
}

/**
 * Send an email: the one way out for every mail. Its kind decides the provider, and a provider that
 * fails is never replaced by another one.
 */
export async function sendEmail(params: SendEmailParams): Promise<{ messageId: string }> {
  // Fail closed before anything else (also in dev/no-key mode).
  const account = checkedKind(params);
  const extraHeaders = params.outbound ? outboundHeaders(params.outbound.tenantId, params.to) : undefined;

  const name = account ? accountMailProviderName() : emailProviderName();
  if (!name) {
    const setting = account && process.env.ACCOUNT_MAIL_PROVIDER?.trim() ? "ACCOUNT_MAIL_PROVIDER" : "EMAIL_PROVIDER";
    logger.error(`EMAIL DISABLED — ${setting} names no known mail service; nothing is sent`);
    throw new EmailSendError("unknown_provider", `EMAIL DISABLED: ${setting} is not a known mail service`);
  }

  if (name === "google") {
    const { settings, missing, invalid } = googleMailSetup();
    if (invalid.length > 0) {
      logger.error({ invalid }, "EMAIL DISABLED — settings of the account mail sender are not usable");
      throw new EmailSendError("bad_settings", `EMAIL DISABLED: ${invalid.join(", ")} not usable`);
    }
    if (!settings) return withoutKey(params, missing.join(", "));
    const id = await sendThroughGoogle(settings, {
      kind: params.kind, to: params.to, subject: params.subject, html: params.body, beforeSend: params.beforeSend,
    }, params.timeoutMs);
    logger.info({ kind: params.kind }, "Account mail sent via Google Workspace");
    return { messageId: id };
  }

  const provider = emailProvider(name);
  const apiKey = process.env[provider.keyName];
  if (!apiKey) return withoutKey(params, provider.keyName);

  const messageId = await deliver(provider, apiKey, {
    to: params.to,
    from: params.from ?? process.env.SENDGRID_FROM_EMAIL ?? "noreply@braavolabs.com",
    subject: params.subject,
    html: params.body,
    replyTo: params.replyTo,
    headers: extraHeaders,
    tracking: params.tracking,
  }, params.timeoutMs);
  // Account mail is logged by its kind: no address of an account holder in the log.
  logger.info(account ? { kind: params.kind, messageId } : { to: params.to, messageId }, `Email sent via ${provider.label}`);

  return { messageId };
}

/**
 * Send a batch of emails (respects daily limit).
 * Bulk mail is contact outreach, so it honors the B-06 gate: while
 * OUTBOUND_EMAIL_ENABLED is not "true" nothing is sent.
 */
export async function sendBatchEmails(
  emails: Array<Omit<ContactEmail, "kind" | "outbound"> & { outbound?: ContactEmail["outbound"] }>,
  dailyLimit = 50,
): Promise<{ sent: number; skipped: number }> {
  if (!isOutboundFeatureEnabled("email")) {
    logger.warn({ count: emails.length }, "Batch email skipped — contact email disabled (B-06)");
    return { sent: 0, skipped: emails.length };
  }

  // Fail closed: bulk contact mail needs the legal config, and every message must
  // carry `outbound` (tenant) so it gets the opt-out headers. A message without
  // it is skipped, never sent bare.
  const missing = missingEmailLegalConfig(getOutboundLegalConfig());
  if (missing.length > 0) {
    logger.warn({ count: emails.length, missing }, "Batch email skipped — legal config incomplete (LEGAL_CONFIG_MISSING)");
    return { sent: 0, skipped: emails.length };
  }

  let sent = 0;
  let skipped = 0;

  for (const email of emails) {
    if (!email.outbound) {
      logger.warn({ to: email.to }, "Batch email skipped — message has no outbound tenant marker");
      skipped++;
      continue;
    }
    if (sent >= dailyLimit) {
      skipped++;
      continue;
    }
    try {
      await sendEmail({
        ...email,
        kind: "contact",
        outbound: email.outbound,
        body: appendLegalFooter(email.body, email.outbound.tenantId, email.to),
      });
      sent++;
    } catch (err) {
      logger.error({ to: email.to, error: err }, "Failed to send email");
      skipped++;
    }
  }

  return { sent, skipped };
}
