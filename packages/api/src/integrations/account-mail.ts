/**
 * Account mail (welcome, address check, password reset, computer code): one place that sends it, counts it and
 * says when it fails. docs/account-mail.md
 *
 * The counts live in this process and start at zero with it. The API process is the only sender.
 */
import { logger } from "../lib/logger";
import { captureException } from "../lib/sentry";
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

/** What an alarm says: the class, the kind of mail and the reason, in fixed words. */
class AccountMailNotSent extends Error {
  readonly code: string;
  constructor(kind: AccountMailKind, reason: string) {
    super("Account mail was not sent");
    this.name = "AccountMailNotSent";
    this.code = `MAIL_${kind}_${reason}`.toUpperCase().replace(/[^A-Z0-9]/g, "_").slice(0, 40);
  }
}

/** Anybody can ask for these mails, so the same alarm is raised once in this time, not once per mail. */
const ALARM_PAUSE_MS = 60 * 60 * 1000;
const alarmedAt = new Map<string, number>();

/**
 * Refusals that speak of the service or its settings, not of one address, one mail or a number that is used up. A word in
 * capitals is the code of a connection that failed: no such host, refused, broken off, a certificate that is not valid.
 */
const WHOLE_SERVICE = /^(http_(401|402|403|429|5\d\d)|timeout|no_answer|no_key|bad_settings|unknown_provider|cap_unknown|egress_denied|token_\w+|[A-Z][A-Z0-9_]{3,})$/;
/**
 * Refusals in a row, with no mail that left between them. One moment can be a hiccup, and a sign-up sends two mails in it, so
 * they have to lie this far apart; and an old one says nothing about now.
 */
const DOWN = { apartMs: 60 * 1000, forMs: 60 * 60 * 1000 };
let refused: { first: number; newest: number } | null = null;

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

/** Every account mail that did not leave comes through here: logged, counted, and raised as an alarm. */
function notSent(kind: AccountMailKind, reason: string): void {
  counts[kind].failed++;
  // An address that asks too often is refused as intended: the sender itself is not failing.
  const intended = reason === "address_cap";
  if (!intended) last = "failing";
  const now = Date.now();
  lastFailedAt = new Date(now).toISOString();
  lastReason = reason;
  // A reset is left out: it is sent only where an account exists, see accountMailDown().
  if (kind !== "reset" && WHOLE_SERVICE.test(reason)) refused = { first: refused && now - refused.newest < DOWN.forMs ? refused.first : now, newest: now };
  accountMailFailedCounter.add(1, { kind });
  logger.error({ kind, reason }, "Account mail was not sent");
  const alarm = new AccountMailNotSent(kind, reason);
  if (intended || now - (alarmedAt.get(alarm.code) ?? -Infinity) < ALARM_PAUSE_MS) return;
  alarmedAt.set(alarm.code, now);
  try { captureException(alarm, { source: "account-mail" }, { server: true }); } catch { /* it stands in the log */ }
}

/** The link of a mail could not be stored, so the mail was not even tried. */
export function accountMailNotSaved(kind: AccountMailKind): void {
  notSent(kind, "not_saved");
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
    notSent(kind, reasonOf(err));
    throw err;
  }
  counts[kind].sent++;
  last = "ok";
  if (kind !== "reset") refused = null;
  lastSentAt = new Date().toISOString();
  return true;
}

/** `failing` means that the newest attempt was refused. */
export function accountMailState(): typeof last {
  return last;
}

function setup() {
  const provider = accountMailProviderName();
  const google = provider === "google" ? googleMailSetup() : undefined;
  const keySet = provider === "google" ? !!google?.settings : provider !== undefined && !!process.env[emailProvider(provider).keyName];
  return { provider, google, keySet };
}

/**
 * Can account mail not be sent at the moment, whoever asks? Everybody may read this, also a stranger who has just typed an
 * address. So resets do not count, neither a refused nor a sent one: a change after a request would tell that the address
 * has an account. What counts are the settings and the mails of sign-ups and of people who are signed in.
 */
export function accountMailDown(): boolean {
  if (process.env.NODE_ENV === "production" && process.env.OFFLINE_MODE !== "true" && !setup().keySet) return true;
  return !!refused && refused.newest - refused.first >= DOWN.apartMs && Date.now() - refused.newest < DOWN.forMs;
}

/** For platform administrators: no address, no key value. */
export function accountMailReport() {
  const { provider, google, keySet } = setup();
  return {
    state: last,
    provider: provider ?? "unknown",
    keySet,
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
  refused = null;
  alarmedAt.clear();
}
