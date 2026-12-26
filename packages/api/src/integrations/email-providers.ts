/**
 * The mail service behind `sendEmail`, chosen with EMAIL_PROVIDER (docs/account-mail.md).
 * SendGrid is the default and its request is unchanged. A name that is not in the list
 * sends nothing: a typing error must not hand mail to another company.
 * Google is not in the list on purpose: it serves account mail only (ACCOUNT_MAIL_PROVIDER, google-mail.ts).
 */

/** Why a mail did not leave. Only fixed words or a status, never the provider's text: it can repeat the address. */
export class EmailSendError extends Error {
  constructor(public readonly reason: string, message: string) {
    super(message);
    this.name = "EmailSendError";
  }
}

/** Reasons that prove that nothing left: a clear answer of the provider, no connection, or our own refusal. */
export const NOTHING_LEFT = /^(http_[34]\d\d|no_key|bad_settings|unknown_provider|no_kind|wrong_kind|agent_call|bad_address|daily_cap|address_cap|cap_unknown|not_saved|egress_denied|token_\w+|ENOTFOUND|EAI_AGAIN|ECONNREFUSED)$/;

export interface OutgoingEmail {
  to: string;
  from: string;
  subject: string;
  html: string;
  replyTo?: string;
  headers?: Record<string, string>;
  tracking?: boolean;
}

interface EmailProvider {
  label: string;
  /** The setting that holds this provider's key. */
  keyName: "SENDGRID_API_KEY" | "EMAIL_API_KEY";
  url: string;
  headers(key: string): Record<string, string>;
  payload(mail: OutgoingEmail): unknown;
  /** Undefined: the answer does not confirm the mail. */
  messageId(response: Response): Promise<string | undefined>;
}

async function field(response: Response, name: string): Promise<string | undefined> {
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  const value = body?.[name];
  return typeof value === "string" && value ? value : undefined;
}

const PROVIDERS = {
  sendgrid: {
    label: "SendGrid",
    keyName: "SENDGRID_API_KEY",
    url: "https://api.sendgrid.com/v3/mail/send",
    headers: key => ({ Authorization: `Bearer ${key}` }),
    payload: mail => ({
      personalizations: [{ to: [{ email: mail.to }], subject: mail.subject }],
      from: { email: mail.from },
      reply_to: mail.replyTo ? { email: mail.replyTo } : undefined,
      headers: mail.headers,
      content: [{ type: "text/html", value: mail.html }],
      tracking_settings: {
        click_tracking: { enable: mail.tracking ?? true, enable_text: mail.tracking === false ? false : undefined },
        open_tracking: { enable: mail.tracking ?? true },
      },
    }),
    messageId: async response => response.headers.get("x-message-id") ?? `sg_${Date.now()}`,
  },
  // Tracking has no field here; it is a setting of the domain at the provider and must be off there.
  resend: {
    label: "Resend",
    keyName: "EMAIL_API_KEY",
    url: "https://api.resend.com/emails",
    headers: key => ({ Authorization: `Bearer ${key}` }),
    payload: mail => ({
      from: mail.from, to: [mail.to], subject: mail.subject, html: mail.html,
      reply_to: mail.replyTo, headers: mail.headers,
    }),
    messageId: response => field(response, "id"),
  },
  postmark: {
    label: "Postmark",
    keyName: "EMAIL_API_KEY",
    url: "https://api.postmarkapp.com/email",
    headers: key => ({ "X-Postmark-Server-Token": key, Accept: "application/json" }),
    payload: mail => ({
      From: mail.from, To: mail.to, Subject: mail.subject, HtmlBody: mail.html, ReplyTo: mail.replyTo,
      Headers: mail.headers && Object.entries(mail.headers).map(([Name, Value]) => ({ Name, Value })),
      TrackOpens: mail.tracking ?? true,
      TrackLinks: mail.tracking === false ? "None" : "HtmlAndText",
    }),
    messageId: response => field(response, "MessageID"),
  },
} satisfies Record<string, EmailProvider>;

export type EmailProviderName = keyof typeof PROVIDERS;

/** The provider in use, read per call. Empty means the default; an unknown name is undefined. */
export function emailProviderName(env: NodeJS.ProcessEnv = process.env): EmailProviderName | undefined {
  const name = env.EMAIL_PROVIDER?.trim().toLowerCase() || "sendgrid";
  return Object.hasOwn(PROVIDERS, name) ? name as EmailProviderName : undefined;
}

/** The provider of account mail: its own setting, or the one of all mail while that is empty. An unknown name is undefined. */
export function accountMailProviderName(env: NodeJS.ProcessEnv = process.env): EmailProviderName | "google" | undefined {
  const own = env.ACCOUNT_MAIL_PROVIDER?.trim().toLowerCase();
  if (!own) return emailProviderName(env);
  return own === "google" ? own : undefined;
}

/** Why contact mail cannot leave in production; asked before anything is claimed. */
export function contactMailProblem(env: NodeJS.ProcessEnv = process.env): "unknown_provider" | "no_key" | undefined {
  if (env.NODE_ENV !== "production" || env.OFFLINE_MODE === "true") return undefined;
  const name = emailProviderName(env);
  if (!name) return "unknown_provider";
  return env[PROVIDERS[name].keyName] ? undefined : "no_key";
}

export function emailProvider(name: EmailProviderName): EmailProvider {
  return PROVIDERS[name];
}

/** Hands one mail to the provider. Throws EmailSendError when it was refused. */
export async function deliver(provider: EmailProvider, key: string, mail: OutgoingEmail, timeoutMs?: number): Promise<string> {
  const response = await fetch(provider.url, {
    method: "POST",
    headers: { ...provider.headers(key), "Content-Type": "application/json" },
    body: JSON.stringify(provider.payload(mail)),
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  if (!response.ok) {
    const answer = await response.text();
    throw new EmailSendError(`http_${response.status}`, `${provider.label} error ${response.status}: ${answer}`);
  }
  const id = await provider.messageId(response);
  if (!id) throw new EmailSendError("no_confirmation", `${provider.label} did not confirm the message`);
  return id;
}
