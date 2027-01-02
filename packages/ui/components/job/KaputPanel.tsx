"use client";
/**
 * BRA-UX-05d — Kaputu Aç: ham listeden okunur teknik görünüme.
 * Yalnız `parseKaput`'un çıkardığı alanlar gösterilir (ham input/output/payload/yol/token/kimlik YOK); serbest metinler
 * maskelenir (`maskKaputText`), sonra kırpılır, düz metin olarak, `overflow-wrap:anywhere`. Sade: kompakt satırlar; Tam: adım kartları.
 */
import { useId } from "react";
import { buildKaputGraph, type Kaput, type KaputStep, type KaputToolCall } from "../../lib/ux-kaput/facts";
import { KaputDag } from "./KaputDag";
import { clipText, safeText } from "../../lib/ux-kaput/mask";
import { ACTIVITY_MAX_LINES, ACTIVITY_SUMMARY_MAX, type KaputActivity } from "../../lib/ux-kaput/activity";
import { money, type T } from "../inbox/InboxParts";
import { saidRefusal, type Say } from "../../lib/refusal";
import { SaidText } from "../RefusalText";

export type KaputLoad = { status: "idle" } | { status: "loading" } | { status: "error" } | { status: "ready"; kaput: Kaput };

export const RUN_ERROR_MAX = 500;
export const REASONING_MAX = 600;
export const NAME_MAX = 120;
const STEP_ERROR_MAX = 300;
const RAW_STATUS_MAX = 40;

const KNOWN = ["completed", "running", "failed", "pending", "skipped", "cancelled"] as const;
type KnownStatus = (typeof KNOWN)[number];
/** Ham durum → bilinen anahtar (yoksa null = "unknown" etiketi). */
export function statusKey(raw: string): KnownStatus | null {
  const s = ["canceled", "rolled_back"].includes(raw.toLowerCase()) ? "cancelled" : raw.toLowerCase();
  return (KNOWN as readonly string[]).includes(s) ? (s as KnownStatus) : null;
}
export { clipText as clip };
/** A refusal in words, both parts masked and clipped like every free text here. */
const shown = ({ said, detail }: { said: string; detail: string | null }, max: number) => <SaidText said={safeText(said, max)} detail={detail && safeText(detail, max)} />;

/** Süre biçimi için saf yardımcı: negatif/sonlu olmayan → null; yuvarlama sonrası eşik (999,6 ms → 1,0 sn). */
export function durationParts(ms: number | null): { unit: "ms" | "s"; value: number } | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const rounded = Math.round(ms);
  return rounded < 1000 ? { unit: "ms", value: rounded } : { unit: "s", value: ms / 1000 };
}

const btn: React.CSSProperties = {
  minHeight: 44, padding: "6px 14px", borderRadius: 10, fontSize: 14, fontWeight: 600, cursor: "pointer",
  background: "var(--color-surface-container-high)", color: "var(--color-on-surface)", border: "1px solid var(--color-surface-container-highest)",
};
const muted: React.CSSProperties = { color: "var(--color-on-surface-variant)", fontSize: 13 };
const wrap: React.CSSProperties = { overflowWrap: "anywhere", wordBreak: "break-word", minWidth: 0 };
const mono: React.CSSProperties = { fontFamily: "var(--font-mono, ui-monospace, monospace)" };
const errStyle: React.CSSProperties = { ...muted, color: "var(--color-error)", ...wrap };
const badgeStyle = (failed: boolean): React.CSSProperties => ({
  display: "inline-block", paddingInline: 8, paddingBlock: 2, borderRadius: 999, fontSize: 12, fontWeight: 700,
  border: `1px solid ${failed ? "var(--color-error)" : "var(--color-surface-container-highest)"}`,
  color: failed ? "var(--color-error)" : "var(--color-on-surface-variant)", background: "var(--color-surface-container)",
});

export default function KaputPanel({ load, full, t, locale, onRetry }: { load: KaputLoad; full: boolean; t: T; locale: string; onRetry: () => void }) {
  const uid = useId();
  if (load.status === "loading" || load.status === "idle") return <div role="status" aria-busy="true" style={muted}>{t("app.jobs.kaput.loading")}</div>;
  if (load.status === "error") {
    return (
      <div role="alert" style={{ ...muted, color: "var(--color-error)" }}>
        {t("app.jobs.kaput.error")} <button type="button" style={btn} onClick={onRetry}>{t("app.inbox.retryLoad")}</button>
      </div>
    );
  }
  const k = load.kaput;
  const unknown = t("app.jobs.kaput.unknown");
  const num = (n: number, o?: Intl.NumberFormatOptions) => { try { return new Intl.NumberFormat(locale, o).format(n); } catch { return String(n); } };
  const percent = (r: number) => num(r, { style: "percent", maximumFractionDigits: 0 });
  const duration = (ms: number | null): string => {
    const p = durationParts(ms);
    if (!p) return unknown;
    return p.unit === "ms" ? t("app.jobs.kaput.millis", { value: num(p.value) }) : t("app.jobs.kaput.seconds", { value: num(p.value, { maximumFractionDigits: 1, minimumFractionDigits: 1 }) });
  };
  const status = (raw: string) => {
    const key = statusKey(raw);
    return key ? t(`app.jobs.kaput.stepStatus.${key}`) : full ? `${t("app.jobs.kaput.stepStatus.unknown")} (${safeText(raw, RAW_STATUS_MAX)})` : t("app.jobs.kaput.stepStatus.unknown");
  };
  const steps = [...k.steps].sort((a, b) => a.index - b.index);
  const total = k.totalCostUsd;
  const budget = k.budgetUsd ?? null;
  const ratio = budget !== null && total !== null ? total / budget : null;
  const runError = k.runError ? safeText(k.runError, RUN_ERROR_MAX) : null;
  // The reason in words when the server names one; the technical text stays below it.
  const known = k.runErrorReason ? saidRefusal("run", k.runError ?? "", k.runErrorReason, t as Say, locale).said : null;

  return (
    <div style={{ display: "grid", gap: 10, minWidth: 0 }} data-testid="job-kaput">
      {runError && (
        <div role="status" data-testid="job-kaput-error" style={{ padding: 12, borderRadius: 10, border: "1px solid var(--color-error)", background: "var(--color-surface-container)", display: "grid", gap: 6, ...wrap }}>
          <strong style={{ color: "var(--color-error)" }}>{t("app.jobs.kaput.runErrorTitle")}</strong>
          <span>{known ? safeText(known, RUN_ERROR_MAX) : t("app.jobs.kaput.runErrorPlain")}</span>
          {full && <pre dir="ltr" style={{ margin: 0, whiteSpace: "pre-wrap", fontSize: 12, ...mono, color: "var(--color-on-surface-variant)", ...wrap }} data-testid="job-kaput-error-raw">{runError}</pre>}
        </div>
      )}
      <div style={wrap}>{t("app.jobs.kaput.summary", {
        steps: k.steps.length, tools: k.toolCallCount, cost: total === null ? "—" : (money(total, locale) ?? "—"), handoffs: k.handoffCount === null ? unknown : k.handoffCount,
      })}</div>
      {budget !== null && total !== null && ratio !== null && (
        <div style={muted} data-testid="job-kaput-budget">
          {t("app.jobs.kaput.budget", { cost: money(total, locale) ?? "—", budget: money(budget, locale) ?? "—", percent: percent(ratio) })}
          {ratio > 1 && <strong data-testid="job-kaput-over" style={{ color: "var(--color-error)" }}> · {t("app.jobs.kaput.overBudget")}</strong>}
        </div>
      )}
      {full && k.activity && k.activity.items.length > 0 && <RunActivity activity={k.activity} t={t} locale={locale} hid={`${uid}-act`} />}
      {steps.length > 0 && <KaputDag graph={buildKaputGraph(k)} steps={steps} t={t} rtl={/^(ar|he|fa|ur)(-|$)/i.test(locale)} status={status} statusKey={statusKey} nameMax={NAME_MAX} />}
      {steps.length === 0 ? <span style={muted}>{t("app.jobs.kaput.noSteps")}</span> : full ? (
        <div style={{ display: "grid", gap: 10 }}>
          {steps.map((s, i) => <FullStep key={s.id} s={s} n={i + 1} hid={`${uid}-s${i}`} t={t} locale={locale} total={total} percent={percent} duration={duration} status={status} />)}
        </div>
      ) : (
        <ol style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 6 }}>
          {steps.map((s, i) => {
            const failed = statusKey(s.status) === "failed";
            const errs = [{ kind: "step" as const, text: s.error, reason: s.errorReason }, ...s.toolCalls.map((c) => ({ kind: "tool" as const, text: c.error, reason: c.errorReason }))].filter((e): e is typeof e & { text: string } => !!e.text);
            return (
              <li key={s.id} style={{ display: "grid", gap: 2, ...wrap }}>
                <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
                  <span style={muted}>{i + 1}.</span><span dir="auto" style={wrap}>{safeText(s.name, NAME_MAX)}</span>
                  <span style={badgeStyle(failed)}>{status(s.status)}</span>
                  {s.toolCalls.length > 0 && <span style={muted}>· {s.toolCalls.length}</span>}
                </div>
                {errs.map((e, j) => <span key={j} dir="auto" style={errStyle}>{t("app.jobs.kaput.errorLabel")}: {shown(saidRefusal(e.kind, e.text, e.reason, t as Say, locale), STEP_ERROR_MAX)}</span>)}
              </li>
            );
          })}
        </ol>
      )}
      <p style={{ ...muted, margin: 0 }}>{t("app.jobs.kaput.later")}</p>
    </div>
  );
}

/** BRA-P2-05 — koşu olay günlüğü (sunucudan; en yeni üstte). Sabit biçimli özet de maskelenir/kırpılır; kimlik gösterilmez. */
function RunActivity({ activity, t, locale, hid }: { activity: KaputActivity; t: T; locale: string; hid: string }) {
  const shown = activity.items.slice(0, ACTIVITY_MAX_LINES);
  const more = activity.hasMore || activity.items.length > ACTIVITY_MAX_LINES;
  const fmtTime = (iso: string) => { try { return new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC", timeZoneName: "short" }).format(new Date(iso)); } catch { return iso; } };
  return (
    <section aria-labelledby={hid} data-testid="job-kaput-activity" style={{ display: "grid", gap: 4, minWidth: 0 }}>
      <h4 id={hid} style={{ margin: 0, fontSize: 14 }}>{t("app.jobs.kaput.activity.title")}</h4>
      <ol style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 2 }}>
        {shown.map((e) => (
          <li key={e.id} style={wrap}>
            <time dateTime={e.at} style={muted}>{fmtTime(e.at)}</time>
            {e.actor && <span style={muted}> · {t(e.actor === "system" ? "app.jobs.kaput.activity.actorSystem" : "app.jobs.kaput.activity.actorUser")}</span>}
            <span> · </span><span dir="auto" style={wrap}>{safeText(e.summary, ACTIVITY_SUMMARY_MAX)}</span>
          </li>
        ))}
      </ol>
      {more && <span style={muted} data-testid="job-kaput-activity-more">{t("app.jobs.kaput.activity.more", { count: shown.length })}</span>}
      {activity.truncated && <span style={muted} data-testid="job-kaput-activity-truncated">{t("app.jobs.kaput.activity.truncated")}</span>}
    </section>
  );
}

function FullStep({ s, n, hid, t, locale, total, percent, duration, status }: {
  s: KaputStep; n: number; hid: string; t: T; locale: string; total: number | null;
  percent: (r: number) => string; duration: (ms: number | null) => string; status: (raw: string) => string;
}) {
  const failed = statusKey(s.status) === "failed";
  const unknown = t("app.jobs.kaput.unknown");
  const share = s.costUsd !== null && total !== null && total > 0 ? percent(s.costUsd / total) : null;
  const mi = s.modelInfo ?? null;
  const modelLabel = mi && (mi.provider || mi.model) ? [mi.provider, mi.model].filter((x): x is string => !!x).map((x) => safeText(x, NAME_MAX)).join(" / ") : null;
  const log = s.log ?? [];
  const fmtNum = (n: number) => { try { return new Intl.NumberFormat(locale).format(n); } catch { return String(n); } };
  const fmtTime = (iso: string) => { try { return new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC", timeZoneName: "short" }).format(new Date(iso)); } catch { return iso; } };
  const row = (label: string, value: React.ReactNode) => (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", ...wrap }}><span style={muted}>{label}:</span><span dir="auto" style={wrap}>{value}</span></div>
  );
  return (
    <section aria-labelledby={hid} data-testid="job-kaput-step" style={{ padding: 12, borderRadius: 10, display: "grid", gap: 6, background: "var(--color-surface-container)", border: `1px solid ${failed ? "var(--color-error)" : "var(--color-surface-container-highest)"}`, ...wrap }}>
      <h4 id={hid} style={{ margin: 0, fontSize: 15, display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
        <span style={muted}>{n}.</span><span dir="auto" style={wrap}>{safeText(s.name, NAME_MAX)}</span><span style={badgeStyle(failed)}>{status(s.status)}</span>
      </h4>
      {row(t("app.jobs.kaput.agent"), s.agentRole ? safeText(s.agentRole, NAME_MAX) : unknown)}
      {row(t("app.jobs.kaput.model"), modelLabel ?? t("app.jobs.kaput.noModel"))}
      {mi?.unknown && mi.model && <div style={wrap} data-testid="job-kaput-unknown-model">{t("app.jobs.kaput.unknownModel", { chosen: safeText(mi.unknown, NAME_MAX), model: safeText(mi.model, NAME_MAX) })}</div>}
      {mi?.mode && row(t("app.jobs.kaput.mode"), t(`app.jobs.kaput.modes.${mi.mode}`))}
      {mi && mi.tried.length > 1 && row(t("app.jobs.kaput.tried"), <span dir="ltr">{mi.tried.map((m) => safeText(m, NAME_MAX)).join(", ")}</span>)}
      {row(t("app.jobs.kaput.tokens"), s.tokens ? t("app.jobs.kaput.tokensValue", { input: s.tokens.input === null ? unknown : fmtNum(s.tokens.input), output: s.tokens.output === null ? unknown : fmtNum(s.tokens.output) }) : unknown)}
      {row(t("app.jobs.kaput.duration"), duration(s.durationMs))}
      {row(t("app.jobs.kaput.stepCost"), s.costUsd !== null ? `${money(s.costUsd, locale) ?? unknown}${share ? ` · ${t("app.jobs.kaput.share", { percent: share })}` : ""}` : unknown)}
      {s.error && row(t("app.jobs.kaput.errorLabel"), <span style={{ color: "var(--color-error)" }}>{shown(saidRefusal("step", s.error, s.errorReason, t as Say, locale), STEP_ERROR_MAX)}</span>)}
      {s.reasoning && row(t("app.jobs.kaput.reasoning"), shown(saidRefusal("note", s.reasoning, s.noteReason, t as Say, locale, s.error), REASONING_MAX))}
      <div style={muted}>{t("app.jobs.kaput.log")}</div>
      {log.length === 0 ? <span style={muted} data-testid="job-kaput-nolog">{t("app.jobs.kaput.noLog")}</span> : (
        <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 2 }} data-testid="job-kaput-log">
          {log.map((e) => <li key={e.kind} style={wrap}>{t(`app.jobs.kaput.logEvent.${e.kind}`, { time: fmtTime(e.at) })}</li>)}
        </ul>
      )}
      <div style={muted}>{t("app.jobs.kaput.tools")}</div>
      {s.toolCalls.length === 0 ? <span style={muted}>{t("app.jobs.kaput.noTools")}</span> : (
        <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 6 }}>
          {s.toolCalls.map((c) => <ToolRow key={c.id} c={c} t={t} locale={locale} duration={duration} status={status} />)}
        </ul>
      )}
    </section>
  );
}

function ToolRow({ c, t, locale, duration, status }: { c: KaputToolCall; t: T; locale: string; duration: (ms: number | null) => string; status: (raw: string) => string }) {
  // Hata taşıyan çağrı "tamamlandı" görünmez (status eksik → varsayılan completed çelişkisi).
  const failed = statusKey(c.status) === "failed" || !!c.error;
  const dur = durationParts(c.durationMs) ? duration(c.durationMs) : null;
  return (
    <li style={{ display: "grid", gap: 2, ...wrap }}>
      <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
        <span dir="ltr" style={{ ...mono, fontSize: 13, ...wrap }}>{safeText(c.toolName, NAME_MAX)}</span>
        <span style={badgeStyle(failed)}>{c.error && statusKey(c.status) !== "failed" ? t("app.jobs.kaput.stepStatus.failed") : status(c.status)}</span>
        {dur && <span style={muted}>{dur}</span>}
      </div>
      {c.error && <span dir="auto" style={errStyle}>{t("app.jobs.kaput.errorLabel")}: {shown(saidRefusal("tool", c.error, c.errorReason, t as Say, locale), STEP_ERROR_MAX)}</span>}
    </li>
  );
}
