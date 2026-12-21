/**
 * ENT-07 (BRA-519) — per-source authorization for issue and chat intake.
 *
 * Behind SOURCE_INTAKE_AUTH (default OFF) and only together with the OTO-09
 * trigger origin gate (TRIGGER_ORIGIN_GATE). With the flag off the company secret
 * keeps its earlier reach; ENT-07 b adds a transition (see intake-source.md): grants can
 * be managed and a grant-signed delivery is accepted, already under the ON rule.
 *
 * The gap: one company-wide `webhookSecret` signs every delivery to
 * POST /hooks/:companySlug/:event. Whoever holds it (a GitHub repo admin who
 * configured the issue hook, a Zapier owner, a former contractor) can inject a
 * "new Jira issue" or a "Slack message" into any pipeline of the company. A
 * signed delivery proves the sender held that one secret; it says nothing about
 * which source the entry came from.
 *
 * The rule (ON):
 *  1. Every issue or chat source (GitHub issues, Jira issues, Slack messages,
 *     Twilio SMS, plus the email-capable Intercom/HubSpot channels that OTO-09
 *     already refuses) is authorized separately: an admin grants that one source
 *     its own signing secret for one company. The grant is revocable and
 *     rotatable; revocation is effective on the next delivery (read fresh).
 *  2. A delivery names its source in `X-Webhook-Source` and must be signed with
 *     that source's own secret. The company-wide secret is not tried for it.
 *  3. An intake pipeline (classified from its installed template, the stored
 *     template copy, its declared events or its `webhookSource` label) runs only
 *     on a delivery verified by a grant for exactly its source. The company-wide
 *     secret no longer starts an intake pipeline (`intake_source_unverified`),
 *     another source's grant does not either (`intake_source_mismatch`), and a
 *     pipeline that maps to more than one source runs on none
 *     (`intake_source_ambiguous`).
 *  4. A source grant authorizes only that source's intake pipelines: it never
 *     starts a generic pipeline (`source_grant_not_for_pipeline`).
 *
 * Classification reads tenant-written pipeline config (like OTO-09): intake-only
 * providers (any event) and intake event families (not only exact catalog names).
 * A relay pipeline that declares only unrelated custom event names is not caught
 * (see intake-source.md, remaining gap).
 */
import crypto from "crypto";
import { getWebhookTemplateById } from "./templates";
import { canonicalEvent, triggerOriginGateEnabled } from "./trigger-origin";

export const sourceIntakeAuthEnabled = (): boolean =>
  process.env.SOURCE_INTAKE_AUTH === "true" && triggerOriginGateEnabled();

export const SOURCE_HEADER = "x-webhook-source";

export type IntakeKind = "issue" | "chat";

/** Each intake source, the provider name the catalog uses, and what it carries. */
export const INTAKE_SOURCES = {
  github: { provider: "github", kind: "issue" },
  jira: { provider: "jira", kind: "issue" },
  hubspot: { provider: "hubspot", kind: "issue" },
  slack: { provider: "slack", kind: "chat" },
  twilio: { provider: "twilio", kind: "chat" },
  intercom: { provider: "intercom", kind: "chat" },
} as const satisfies Record<string, { provider: string; kind: IntakeKind }>;

export type IntakeSourceId = keyof typeof INTAKE_SOURCES;

export const isIntakeSourceId = (v: unknown): v is IntakeSourceId =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(INTAKE_SOURCES, v);

/**
 * Providers treated as intake for any event (fail closed): Jira, Slack and Twilio exist on the
 * platform only as issue/chat/SMS sources. Their few non-intake events (Jira sprint, Slack
 * team_join, Twilio call status) then also need the source grant. GitHub, HubSpot and Intercom
 * also send clearly non-intake events (push, deals, user signups), so for them the event decides.
 */
const INTAKE_ONLY_PROVIDERS: ReadonlySet<IntakeSourceId> = new Set<IntakeSourceId>(["jira", "slack", "twilio"]);

/**
 * The intake source of one event name (canonical form, see canonicalEvent), by family rather
 * than exact spelling, so `issues.opened`, `jira:comment_created`, `message.channels` or
 * `sms.delivered` are caught as well as the catalog names.
 */
export function sourceOfEvent(event: unknown): IntakeSourceId | undefined {
  if (typeof event !== "string" || !event) return undefined;
  const c = canonicalEvent(event);
  const family = (...prefixes: string[]) => prefixes.some((p) => c === p || c.startsWith(p + ".") || c.startsWith(p + "_"));
  if (family("issues", "issue", "issue_comment", "discussion", "discussion_comment")) return "github";
  // Jira also sends bare names: comment_created, worklog_updated, issuelink_created.
  if (c.startsWith("jira_") || c.startsWith("jira.") || family("comment", "worklog", "issuelink")) return "jira";
  if (family("ticket")) return "hubspot";
  if (family("message", "app_mention", "event_callback") || c.startsWith("reaction_")) return "slack";
  if (family("sms", "incoming_message", "inbound_sms")) return "twilio";
  if (family("conversation")) return "intercom";
  return undefined;
}

const sourceOfProvider = (provider: unknown): IntakeSourceId | undefined => {
  if (typeof provider !== "string") return undefined;
  const p = provider.trim().toLowerCase();
  return (Object.keys(INTAKE_SOURCES) as IntakeSourceId[]).find((s) => INTAKE_SOURCES[s].provider === p);
};

/**
 * The intake source of a (provider, event) pair. An intake-only provider wins over the event
 * family (Twilio `message.received` is Twilio, not Slack); otherwise the event decides.
 */
function sourcesOfPair(provider: unknown, event: unknown): Array<IntakeSourceId | undefined> {
  const byProvider = sourceOfProvider(provider);
  if (byProvider && INTAKE_ONLY_PROVIDERS.has(byProvider)) return [byProvider];
  return [sourceOfEvent(event)];
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/**
 * Every intake source a pipeline config maps to. Any one signal is enough (a tampered
 * templateId must not launder a stored issue/chat provider, nor the other way round).
 */
export function intakeSourcesOf(pipelineConfig: unknown): Set<IntakeSourceId> {
  const config = asRecord(pipelineConfig) ?? {};
  const out = new Set<IntakeSourceId>();
  const add = (s: IntakeSourceId | undefined) => {
    if (s) out.add(s);
  };
  const tpl = asRecord(config.webhookTemplate);
  if (tpl) {
    const catalog = typeof tpl.templateId === "string" ? getWebhookTemplateById(tpl.templateId) : undefined;
    if (catalog) sourcesOfPair(catalog.provider, catalog.eventType).forEach(add);
    // The stored copy counts on its own: an intake event under any provider still maps to its source.
    sourcesOfPair(tpl.provider, tpl.eventType).forEach(add);
  }
  if (Array.isArray(config.webhookEvents)) for (const e of config.webhookEvents) add(sourceOfEvent(e));
  // The label, case-insensitive, may name a source or its provider.
  add(sourceOfProvider(config.webhookSource));
  return out;
}

export type IntakeRefusal =
  | "intake_source_unverified"
  | "intake_source_mismatch"
  | "intake_source_ambiguous"
  | "source_grant_not_for_pipeline";

export type IntakeDecision =
  | { allow: true; source: IntakeSourceId | null }
  | { allow: false; reason: IntakeRefusal };

/**
 * Decide whether a delivery verified by `verifiedSource` (a source grant) or by the
 * company-wide secret (`null`) may start a pipeline with this config.
 */
export function decideIntake(pipelineConfig: unknown, verifiedSource: IntakeSourceId | null): IntakeDecision {
  const sources = intakeSourcesOf(pipelineConfig);
  if (sources.size === 0) {
    return verifiedSource ? { allow: false, reason: "source_grant_not_for_pipeline" } : { allow: true, source: null };
  }
  if (sources.size > 1) return { allow: false, reason: "intake_source_ambiguous" };
  const [source] = sources;
  if (!verifiedSource) return { allow: false, reason: "intake_source_unverified" };
  if (verifiedSource !== source) return { allow: false, reason: "intake_source_mismatch" };
  return { allow: true, source };
}

// ─── Source grants (stored in Company.config.intakeSources) ─────────────
//
// Company.config is private by default (company/redact.ts allowlist) and not writable
// through company PATCH (allowlist), like the existing webhookSecret. Company create is a
// known gap (intake-source.md).

export const GRANTS_KEY = "intakeSources";

export type SourceGrant = {
  kind: IntakeKind;
  secret?: string;
  grantedBy: string;
  grantedAt: string;
  revokedBy?: string;
  revokedAt?: string;
};

const SECRET_RE = /^[a-f0-9]{64}$/;

function grantsOf(companyConfig: unknown): Record<string, unknown> {
  return asRecord(asRecord(companyConfig)?.[GRANTS_KEY]) ?? {};
}

/** The signing secret of an active grant for `source`, or undefined (never granted, revoked, malformed). */
export function activeSourceSecret(companyConfig: unknown, source: IntakeSourceId): string | undefined {
  const g = asRecord(grantsOf(companyConfig)[source]);
  if (!g || g.revokedAt !== undefined) return undefined;
  return typeof g.secret === "string" && SECRET_RE.test(g.secret) ? g.secret : undefined;
}

/** Grant list without secrets, for the admin API and audit. */
export function describeGrants(companyConfig: unknown) {
  const grants = grantsOf(companyConfig);
  return (Object.keys(INTAKE_SOURCES) as IntakeSourceId[]).map((source) => {
    const g = asRecord(grants[source]);
    return {
      source,
      kind: INTAKE_SOURCES[source].kind,
      active: activeSourceSecret(companyConfig, source) !== undefined,
      grantedAt: typeof g?.grantedAt === "string" ? g.grantedAt : null,
      revokedAt: typeof g?.revokedAt === "string" ? g.revokedAt : null,
    };
  });
}

/** New company config with a fresh grant (rotation replaces any earlier secret) and the new secret. */
export function withGrant(companyConfig: unknown, source: IntakeSourceId, actor: string, now: Date) {
  const secret = crypto.randomBytes(32).toString("hex");
  const grant: SourceGrant = { kind: INTAKE_SOURCES[source].kind, secret, grantedBy: actor, grantedAt: now.toISOString() };
  const base = asRecord(companyConfig) ?? {};
  return { config: { ...base, [GRANTS_KEY]: { ...grantsOf(companyConfig), [source]: grant } }, secret };
}

/** New company config with the grant revoked and its secret dropped, or undefined when nothing is active. */
export function withRevokedGrant(companyConfig: unknown, source: IntakeSourceId, actor: string, now: Date) {
  const g = asRecord(grantsOf(companyConfig)[source]);
  if (!g || activeSourceSecret(companyConfig, source) === undefined) return undefined;
  const { secret: _dropped, ...rest } = g;
  const base = asRecord(companyConfig) ?? {};
  return {
    ...base,
    [GRANTS_KEY]: { ...grantsOf(companyConfig), [source]: { ...rest, revokedBy: actor, revokedAt: now.toISOString() } },
  };
}
