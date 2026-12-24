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
import { deliver, emailProvider, emailProviderName, EmailSendError } from "./email-providers";

// Warn-once latch for the dev/no-key no-op path, so local logs aren't
// spammed on every send attempt.
let warnedEmailDisabled = false;

interface SendEmailParams {
  to: string;
  subject: string;
  body: string;
  from?: string;
  replyTo?: string;
  /** Transactional account messages keep token-bearing links untracked. */
  tracking?: boolean;
  /**
   * Set ONLY by contact-outreach callers (draft send, sequence runner). Adds
   * List-Unsubscribe / List-Unsubscribe-Post headers and refuses the send with
   * LEGAL_CONFIG_MISSING while the legal config is incomplete. Account emails
   * never set it; their payload and headers are unchanged.
   */
  outbound?: { tenantId: string };
  /** Account mail only: how long a silent provider is waited for. */
  timeoutMs?: number;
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
 * Send an email through the chosen provider.
 * Falls back to logging in development when the provider's key is not set.
 */
export async function sendEmail(params: SendEmailParams): Promise<{ messageId: string }> {
  // Fail closed before anything else (also in dev/no-key mode).
  const extraHeaders = params.outbound ? outboundHeaders(params.outbound.tenantId, params.to) : undefined;

  const name = emailProviderName();
  if (!name) {
    logger.error("EMAIL DISABLED — EMAIL_PROVIDER names no known mail service; nothing is sent");
    throw new EmailSendError("unknown_provider", "EMAIL DISABLED: EMAIL_PROVIDER is not a known mail service");
  }
  const provider = emailProvider(name);
  const apiKey = process.env[provider.keyName];

  if (!apiKey) {
    // In production a missing key must surface as a FAILURE, not a fake
    // success — otherwise verification / reset / welcome emails silently
    // vanish while every caller believes they were delivered.
    // (OFFLINE_MODE is the one sanctioned exception: air-gapped
    // self-hosted deployments deliberately skip outbound SaaS calls.)
    if (env.NODE_ENV === "production" && !env.OFFLINE_MODE) {
      logger.error(`EMAIL DISABLED — ${provider.keyName} is not set in production; refusing to fake a successful send`);
      throw new EmailSendError("no_key", `EMAIL DISABLED: ${provider.keyName} is not configured`);
    }
    // Development / offline mode — log instead of sending (warn once)
    if (!warnedEmailDisabled) {
      warnedEmailDisabled = true;
      logger.warn(`EMAIL DISABLED — ${provider.keyName} not set; emails will be logged instead of sent`);
    }
    logger.info(
      // Offline production keeps addresses and names out of the log as well.
      env.NODE_ENV === "production" ? {} : { to: params.to, subject: params.subject },
      `Email would be sent (${provider.keyName} not set)`,
    );
    return { messageId: `dev_${Date.now()}` };
  }

  const messageId = await deliver(provider, apiKey, {
    to: params.to,
    from: params.from ?? process.env.SENDGRID_FROM_EMAIL ?? "noreply@braavolabs.com",
    subject: params.subject,
    html: params.body,
    replyTo: params.replyTo,
    headers: extraHeaders,
    tracking: params.tracking,
  }, params.timeoutMs);
  logger.info({ to: params.to, messageId }, `Email sent via ${provider.label}`);

  return { messageId };
}

/**
 * Send a batch of emails (respects daily limit).
 * Bulk mail is contact outreach, so it honors the B-06 gate: while
 * OUTBOUND_EMAIL_ENABLED is not "true" nothing is sent.
 */
export async function sendBatchEmails(
  emails: Array<SendEmailParams & { outbound?: { tenantId: string } }>,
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
