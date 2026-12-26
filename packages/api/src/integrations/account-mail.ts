/**
 * Account mail (welcome, address check, password reset, computer code): one place that sends it, counts it and
 * says when it fails. docs/account-mail.md
 *
 * The counts live in this process and start at zero with it. The API process is the only sender.
 */
import { logger } from "../lib/logger";
import { accountMailFailedCounter } from "../lib/telemetry";
import { sendEmail, type AccountMailKind } from "./email";
import { accountMailProviderName, emailProvider, EmailSendError, NOTHING_LEFT } from "./email-providers";
import { googleMailDay, googleMailSetup } from "./google-mail";

/** A provider that says nothing is given up after this time, so that "send again" can answer. */
const TIMEOUT_MS = 15_000;

type Counts = Record<AccountMailKind, { sent: number; failed: number }>;
const zero = (): Counts => ({
  welcome: { sent: 0, failed: 0 }, verify: { sent: 0, failed: 0 }, reset: { sent: 0, failed: 0 },
  connect: { sent: 0, failed: 0 }, "second-step": { sent: 0, failed: 0 },
});

let counts = zero();
let last: "none-yet" | "ok" | "failing" = "none-yet";
let lastSentAt: string | null = null;
let lastFailedAt: string | null = null;
let lastReason: string | null = null;

/** A fixed word, a status or an error name. Never the message: it can hold the address. */
function reasonOf(err: unknown): string {
  if (err instanceof EmailSendError) return err.reason;
  const { name, cause } = (err ?? {}) as { name?: unknown; cause?: { code?: unknown } };
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  const word = typeof cause?.code === "string" ? cause.code : name;
  return typeof word === "string" && /^[A-Za-z0-9_]{1,40}$/.test(word) ? word : "unknown";
}

/** Does the sender in use count its mails and refuse some of them? Then `beforeSend` says when a mail really goes out. */
export function accountMailIsCounted(): boolean {
  return accountMailProviderName() === "google";
}

/** After a failed send: could the mail arrive all the same (no answer in time, an unclear one)? */
export function accountMailMayArrive(err: unknown): boolean {
  return !NOTHING_LEFT.test(reasonOf(err));
}

/**
 * Sends one account mail. True: the provider took it. False: no provider is set up here
 * (development, offline mode) and it was only noted in the log. Throws when it was refused.
 */
export async function sendAccountEmail(
  kind: AccountMailKind,
  mail: { to: string; subject: string; body: string; beforeSend?: () => Promise<unknown> },
): Promise<boolean> {
  try {
    const { messageId } = await sendEmail({ kind, to: mail.to, subject: mail.subject, body: mail.body, tracking: false, timeoutMs: TIMEOUT_MS, beforeSend: mail.beforeSend });
    if (messageId.startsWith("dev_")) return false;
  } catch (err) {
    const reason = reasonOf(err);
    counts[kind].failed++;
    // An address that asks too often is refused as intended: the sender itself is not failing.
    if (reason !== "address_cap") last = "failing";
    lastFailedAt = new Date().toISOString();
    lastReason = reason;
    accountMailFailedCounter.add(1, { kind });
    logger.error({ kind, reason }, "Account mail was not sent");
    throw err;
  }
  counts[kind].sent++;
  last = "ok";
  lastSentAt = new Date().toISOString();
  return true;
}

/** `failing` means that the newest attempt was refused. */
export function accountMailState(): typeof last {
  return last;
}

/** For platform administrators: no address, no key value. */
export function accountMailReport() {
  const provider = accountMailProviderName();
  const google = provider === "google" ? googleMailSetup() : undefined;
  return {
    state: last,
    provider: provider ?? "unknown",
    keySet: provider === "google" ? !!google?.settings : provider !== undefined && !!process.env[emailProvider(provider).keyName],
    // Names of settings and numbers only.
    ...(google ? { missing: google.missing, invalid: google.invalid, day: googleMailDay() } : {}),
    counts: structuredClone(counts),
    lastSentAt, lastFailedAt, lastReason,
  };
}

export function resetAccountMailForTests(): void {
  counts = zero();
  last = "none-yet";
  lastSentAt = lastFailedAt = lastReason = null;
}
