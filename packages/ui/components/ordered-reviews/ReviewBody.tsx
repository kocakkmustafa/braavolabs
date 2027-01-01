import { Fragment, type ReactNode } from "react";
import { agentFacts, asText, signedCount, type ReviewState, type ReviewView, type Shown } from "../../lib/ordered-reviews/parse";

type T = (key: string, values?: Record<string, string | number>) => string;
type Formats = { number: (n: number) => string; time: (at: string) => string };
export const STATE_KEY: Record<ReviewState, string> = {
  waiting: "stateWaiting", approved: "stateApproved", rejected: "stateRejected", used: "stateUsed", expired: "stateExpired" };

const muted = { color: "var(--color-on-surface-variant)", fontSize: 13 } as const;
const box = { whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 480, overflow: "auto", margin: 0, padding: 12, borderRadius: 12, fontSize: 13,
  background: "var(--color-surface-container-low)", color: "var(--color-on-surface)", border: "1px solid var(--color-outline-variant)" } as const;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <h2 style={{ fontSize: 15, fontWeight: 700, margin: 0, color: "var(--color-on-surface)", overflowWrap: "anywhere" }}>{title}</h2>
      {children}
    </section>
  );
}
const Text = ({ label, value }: { label: string; value: string }) => <pre role="region" aria-label={label} tabIndex={0} dir="auto" style={box}>{value}</pre>;
const Lines = ({ items, none }: { items: ReactNode[]; none: string }) => items.length === 0 ? <p style={{ ...muted, margin: 0 }}>{none}</p>
  : <ul style={{ margin: 0, paddingInlineStart: 18, fontSize: 14 }}>{items.map((line, i) => <li key={i} dir={typeof line === "string" ? "auto" : undefined} style={{ overflowWrap: "anywhere" }}>{line}</li>)}</ul>;
/** Each part keeps its own reading direction: an Arabic date beside a Latin tool name stays in one piece. */
const Parts = ({ of }: { of: (string | null | undefined)[] }) => <>{of.filter(Boolean).map((part, i) => <Fragment key={i}>{i > 0 && " · "}<bdi>{part}</bdi></Fragment>)}</>;

/** Everything the signatures cover, to read. There is nothing to press in here: a signature needs the phone's key. */
export default function ReviewBody({ review, t, format, modeName }: { review: ReviewView; t: T; format: Formats; modeName?: (mode: string) => string | null }) {
  const { step, agent, models, input } = review;
  const value = (title: string, shown: Shown, from?: string) => (
    <Section title={title}>
      {from && <p dir="auto" style={{ ...muted, margin: 0 }}>{from}</p>}
      {shown.cut && <p role="note" style={{ margin: 0, fontSize: 13, fontWeight: 700 }}>{t("cut", { shown: format.number(shown.text.length), total: format.number(shown.length) })}</p>}
      {shown.redacted && <p role="note" style={{ margin: 0, fontSize: 13, fontWeight: 700 }}>{t("redacted")}</p>}
      <Text label={title} value={shown.text} />
      {/* Never beside a hidden value: a fingerprint is that of the whole of it. */}
      {shown.sha256 && !shown.redacted && <p style={{ ...muted, margin: 0, overflowWrap: "anywhere" }}>{t("fingerprint")}: <code dir="ltr">{shown.sha256}</code></p>}
    </Section>
  );
  const name = (p: { name: string | null }) => p.name ?? t("unknownPerson");
  const tools = Array.isArray(agent.tools) ? agent.tools.map(String) : [];
  const facts = [
    ...(models.mode ? [[modeName?.(models.mode), models.mode].filter(Boolean).join(" · ")] : []),
    ...(models.localEngine ? [t("modelsLocal")] : []),
    ...models.providers.map(p => [p.provider, p.model, p.endpoint].filter(Boolean).join(" · ")),
    ...(models.autoSelection ? [t("modelsAuto")] : []),
    ...(models.ownerProviders.length ? [`${t("modelsOwner")} ${models.ownerProviders.join(", ")}`] : []),
  ];
  return (
    <div style={{ display: "grid", gap: 20, minWidth: 0 }}>
      <div role="status" style={{ display: "grid", gap: 4 }}>
        <p style={{ margin: 0, fontWeight: 700 }}>{t(review.outdated ? "outdated" : STATE_KEY[review.state])}</p>
        <p style={{ ...muted, margin: 0 }}>{t("progress", { done: signedCount(review.reviewers), total: review.reviewerCount })}
          {review.expiresAt && !review.outdated ? ` · ${t("openUntil", { time: format.time(review.expiresAt) })}` : ""}</p>
        {review.changed && <p role="note" style={{ margin: 0, fontWeight: 700 }}>{t("changed")}</p>}
        {review.state === "waiting" && review.runStatus === "PAUSED" && <p style={{ margin: 0 }}>{t("paused")}</p>}
        {review.myTurn && !review.outdated && <p data-testid="ordered-review-turn" style={{ margin: 0, fontWeight: 700 }}>{t("yourTurn")} {t("signOnPhone")}</p>}
      </div>
      {review.attempt > 1 && (
        <Section title={t("attempt", { count: review.attempt })}>
          <Lines none={t("attemptNone")} items={review.earlierAttempts.flatMap(a => a.tools.map(tool => <Parts of={[tool.name, tool.status, a.endedAt && format.time(a.endedAt)]} />))} />
        </Section>
      )}
      <Section title={t("reviewers")}>
        <ol style={{ margin: 0, paddingInlineStart: 20, fontSize: 14 }}>
          {review.reviewers.map((r, i) => <li key={i} style={{ overflowWrap: "anywhere" }}><bdi>{name(r)}</bdi> · {r.decision === null ? t("notSigned")
            : t(r.decision === "APPROVED" ? "approvedAt" : "rejectedAt", { time: r.at ? format.time(r.at) : "—" })}</li>)}
        </ol>
        <p style={{ ...muted, margin: 0 }}>{t("requester")}: <bdi>{name(review.requester)}</bdi></p>
      </Section>
      <Section title={`${t("step")}: ${step.name}`}>
        <p style={{ ...muted, margin: 0 }}><bdi>{review.companyName}</bdi> · {t("role")}: <bdi>{step.agentRole}</bdi></p>
      </Section>
      {value(t("input"), input, review.inputFrom.length ? t("inputFrom", { steps: review.inputFrom.join(", ") }) : t("inputRun"))}
      {review.memory.map(m => <div key={m.key} style={{ minWidth: 0 }}>{value(t("memory", { name: m.key }), m)}</div>)}
      <Section title={t("instructions")}>
        {agent.systemPrompt ? <Text label={t("instructions")} value={asText(agent.systemPrompt)} /> : <p style={{ ...muted, margin: 0 }}>{t("none")}</p>}
        <Lines none={t("none")} items={agentFacts(agent)} />
      </Section>
      <Section title={t("tools")}><Lines none={t("none")} items={tools} /></Section>
      <Section title={t("connectors")}><Lines none={t("none")} items={review.connectors.map(c => <Parts of={[c.name, c.server, c.title, c.description]} />)} /></Section>
      {review.connectors.map((c, i) => <div key={i} style={{ minWidth: 0 }}>{value(`${t("connectors")}: ${c.name}`, c.parameters)}</div>)}
      <Section title={t("models")}><Lines none={t("modelsNone")} items={facts} /></Section>
      <Section title={t("settings")}><Text label={t("settings")} value={asText(step.config)} /></Section>
    </div>
  );
}
