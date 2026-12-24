/**
 * ENT-07 activation preparation — what would stop when SOURCE_INTAKE_AUTH (and the OTO-09
 * gate it needs, TRIGGER_ORIGIN_GATE) is turned on.
 *
 * Pure functions only: the operator script (src/scripts/ent-07-intake-inventory.ts) reads the
 * rows and calls these. The verdicts reuse the router's own decisions (decideTrigger for OTO-09,
 * intakeSourcesOf/decideIntake for ENT-07) so the inventory cannot drift from what POST /hooks
 * will do. Nothing here returns a secret: grants are reduced to active/revoked/none and the
 * company webhookSecret to configured yes/no.
 */
import { decideTrigger, type TriggerRefusal } from "./trigger-origin";
import {
  INTAKE_SOURCES, activeSourceSecret, describeGrants, intakeSourcesOf, sourceUndeclared,
  type IntakeSourceId,
} from "./intake-source";

/**
 * What happens to one WEBHOOK pipeline once both flags are on.
 * - `continues`: generic pipeline, still started by the company webhookSecret (OTO-09 permitting).
 * - `stops_oto09_email` / `stops_oto09_undeclared`: refused by the OTO-09 gate itself
 *   (email-capable source, or no declared events); granting a source does not help.
 * - `stops_until_granted`: intake pipeline of one source with no active grant for it.
 * - `stops_until_sender_switches`: intake pipeline whose source grant is active; it runs only
 *   once the sender signs with that grant and sends `X-Webhook-Source: <source>`.
 * - `stops_ambiguous`: pipeline maps to two or more sources; it runs on none until its config
 *   names one source (fix the pipeline, not the grants).
 * - `stops_source_undeclared`: the declared events do not tell what feeds the pipeline; it runs once an
 *   admin says so (PUT /api/v1/webhooks/pipelines/:id/trigger, source `none` or the real one).
 * - `not_receiving`: pipeline disabled, company not ACTIVE, or company without a webhookSecret
 *   (POST /hooks answers 403 to it today); nothing reaches it now, so nothing stops.
 */
export type ActivationVerdict =
  | "continues"
  | "stops_oto09_email"
  | "stops_oto09_undeclared"
  | "stops_until_granted"
  | "stops_until_sender_switches"
  | "stops_ambiguous"
  | "stops_source_undeclared"
  | "not_receiving";

export type PipelineRow = { id: string; companyId: string; enabled: boolean; config: unknown };
export type CompanyRow = { id: string; tenantId: string; slug: string; status: string; config: unknown };

/** Deliveries seen per event name in the look-back window (from activity_log `webhook.<event>`). */
export type EventCounts = Record<string, number>;

export type PipelineReport = {
  pipelineId: string;
  enabled: boolean;
  intakeSources: IntakeSourceId[];
  /** OTO-09 decision for a probe event this pipeline declares (or why none is declared). */
  oto09: "allowed" | TriggerRefusal;
  verdict: ActivationVerdict;
  /** Deliveries in the window that reach this pipeline today (flags off: every delivery). */
  deliveriesToday: number;
  /** Of those, deliveries whose event OTO-09 would still bind to this pipeline. */
  deliveriesDeclared: number;
  /**
   * Deliveries that reach the pipeline today but carry an event it does not declare: with the
   * OTO-09 gate on they no longer start it (also for `continues`). Often intended (an event meant
   * for another pipeline), but check it before activation.
   */
  deliveriesUndeclared: number;
};

export type CompanyReport = {
  companyId: string;
  tenantId: string;
  slug: string;
  status: string;
  webhookSecretConfigured: boolean;
  grants: Array<{ source: IntakeSourceId; state: "active" | "inactive" | "none" }>;
  deliveriesInWindow: number;
  pipelines: PipelineReport[];
  /** Sources an admin must grant before the flag (intake pipelines of that source exist, no active grant). */
  grantsNeeded: IntakeSourceId[];
  /** Sources already granted whose sender must switch to the grant secret and header. */
  sendersToSwitch: IntakeSourceId[];
};

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const hasCompanySecret = (config: unknown): boolean => {
  const secret = asRecord(config)?.webhookSecret;
  return typeof secret === "string" && secret.length > 0;
};

/** OTO-09 outcome independent of the delivered event: email first, then "declares anything". */
function oto09Of(config: unknown): "allowed" | TriggerRefusal {
  // A probe event no real pipeline declares: its outcome separates "email" and "nothing declared"
  // from "declares something" (allow or event_not_bound both mean the latter).
  const probe = decideTrigger(config, "\u0000ent07-inventory-probe");
  if (!probe.allow && probe.reason !== "event_not_bound") return probe.reason;
  return "allowed";
}

export function classifyPipeline(
  pipeline: PipelineRow,
  company: Pick<CompanyRow, "status" | "config">,
  events: EventCounts = {},
): PipelineReport {
  const sources = [...intakeSourcesOf(pipeline.config)].sort();
  const oto09 = oto09Of(pipeline.config);
  const receiving = pipeline.enabled && company.status === "ACTIVE" && hasCompanySecret(company.config);
  const total = Object.values(events).reduce((a, b) => a + b, 0);
  const declared = Object.entries(events)
    .filter(([event]) => decideTrigger(pipeline.config, event).allow)
    .reduce((a, [, n]) => a + n, 0);

  let verdict: ActivationVerdict;
  if (!receiving) verdict = "not_receiving";
  else if (oto09 === "email_origin_unverified") verdict = "stops_oto09_email";
  else if (oto09 !== "allowed") verdict = "stops_oto09_undeclared";
  else if (sources.length === 0) verdict = sourceUndeclared(pipeline.config) ? "stops_source_undeclared" : "continues";
  else if (sources.length > 1) verdict = "stops_ambiguous";
  else verdict = activeSourceSecret(company.config, sources[0]) ? "stops_until_sender_switches" : "stops_until_granted";

  return {
    pipelineId: pipeline.id,
    enabled: pipeline.enabled,
    intakeSources: sources,
    oto09,
    verdict,
    deliveriesToday: receiving ? total : 0,
    deliveriesDeclared: receiving && oto09 === "allowed" ? declared : 0,
    deliveriesUndeclared: receiving ? total - (oto09 === "allowed" ? declared : 0) : 0,
  };
}

export function reportCompany(company: CompanyRow, pipelines: PipelineRow[], events: EventCounts = {}): CompanyReport {
  const grants = describeGrants(company.config).map((g) => ({
    source: g.source,
    state: g.active ? ("active" as const) : g.revokedAt || g.grantedAt ? ("inactive" as const) : ("none" as const),
  }));
  const reports = pipelines.map((p) => classifyPipeline(p, company, events)).sort((a, b) => a.pipelineId.localeCompare(b.pipelineId));
  const pick = (v: ActivationVerdict) =>
    [...new Set(reports.filter((r) => r.verdict === v).map((r) => r.intakeSources[0]))].sort() as IntakeSourceId[];
  return {
    companyId: company.id,
    tenantId: company.tenantId,
    slug: company.slug,
    status: company.status,
    webhookSecretConfigured: hasCompanySecret(company.config),
    grants,
    deliveriesInWindow: Object.values(events).reduce((a, b) => a + b, 0),
    pipelines: reports,
    grantsNeeded: pick("stops_until_granted"),
    sendersToSwitch: pick("stops_until_sender_switches"),
  };
}

export type InventorySummary = {
  companies: number;
  companiesAffected: number;
  pipelines: Record<ActivationVerdict, number>;
  /** Receiving pipelines (any verdict) that got deliveries in the window whose event they do not declare. */
  pipelinesWithUndeclaredTraffic: number;
  grantsNeeded: Record<IntakeSourceId, number>;
};

export function summarize(reports: CompanyReport[]): InventorySummary {
  const pipelines = {
    continues: 0, stops_oto09_email: 0, stops_oto09_undeclared: 0, stops_until_granted: 0,
    stops_until_sender_switches: 0, stops_ambiguous: 0, stops_source_undeclared: 0, not_receiving: 0,
  } satisfies Record<ActivationVerdict, number>;
  const grantsNeeded = Object.fromEntries(Object.keys(INTAKE_SOURCES).map((s) => [s, 0])) as Record<IntakeSourceId, number>;
  let affected = 0;
  let undeclared = 0;
  for (const c of reports) {
    let hit = false;
    for (const p of c.pipelines) {
      pipelines[p.verdict]++;
      if (p.verdict !== "continues" && p.verdict !== "not_receiving") hit = true;
      if (p.deliveriesUndeclared > 0) undeclared++;
    }
    for (const s of c.grantsNeeded) grantsNeeded[s]++;
    if (hit) affected++;
  }
  return { companies: reports.length, companiesAffected: affected, pipelines, pipelinesWithUndeclaredTraffic: undeclared, grantsNeeded };
}

/** Plain-text rendering for the operator (no secrets, no pipeline names or payloads). */
export function renderText(reports: CompanyReport[], summary: InventorySummary, windowDays: number): string {
  const lines: string[] = [];
  lines.push(`ENT-07 activation inventory (read only) · window ${windowDays} days`);
  lines.push(
    `companies with WEBHOOK pipelines or grants: ${summary.companies} · affected: ${summary.companiesAffected}`,
  );
  lines.push(
    "pipelines: " + (Object.entries(summary.pipelines) as Array<[string, number]>).map(([k, v]) => `${k}=${v}`).join(" "),
  );
  lines.push(`pipelines with undeclared event traffic (OTO-09 stops those deliveries): ${summary.pipelinesWithUndeclaredTraffic}`);
  lines.push(
    "grants needed (companies per source): " +
      (Object.entries(summary.grantsNeeded) as Array<[string, number]>).map(([k, v]) => `${k}=${v}`).join(" "),
  );
  for (const c of reports) {
    lines.push("");
    lines.push(
      `company ${c.companyId} (${c.slug}, ${c.status}) tenant ${c.tenantId} · webhookSecret ${c.webhookSecretConfigured ? "configured" : "missing"} · deliveries ${c.deliveriesInWindow}`,
    );
    const active = c.grants.filter((g) => g.state !== "none").map((g) => `${g.source}:${g.state}`);
    lines.push(`  grants: ${active.length ? active.join(" ") : "none"}`);
    if (c.grantsNeeded.length) lines.push(`  GRANT BEFORE FLAG: ${c.grantsNeeded.join(" ")}`);
    if (c.sendersToSwitch.length) lines.push(`  SWITCH SENDER TO GRANT: ${c.sendersToSwitch.join(" ")}`);
    for (const p of c.pipelines) {
      lines.push(
        `  pipeline ${p.pipelineId} ${p.enabled ? "enabled" : "disabled"} · sources ${p.intakeSources.join("+") || "-"} · oto09 ${p.oto09} · ${p.verdict} · deliveries ${p.deliveriesToday} (declared ${p.deliveriesDeclared}, undeclared ${p.deliveriesUndeclared})`,
      );
    }
  }
  return lines.join("\n") + "\n";
}
