"use client";
/** On a company's CRM tab: the email sequences that stand still, why each does, and the button that starts one again. Nothing to say: no card. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { currentTimeZone, formatDateTime } from "../../i18n/locales";
import { useLocalizedFailure } from "../../lib/localized-error";
import { pausedConnection, readMore, readPaused, without, type PausedItem, type PausedPort, type PausedView } from "../../lib/outreach/paused";
import { useAppStore } from "../../lib/store";
import { Action, Said, Section } from "../memory/parts";

export default function PausedSequences({ companyId }: { companyId: string }) {
  const signIn = useAppStore((s) => s.sessionRevision);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- signIn stands for the session the connection reads itself
  const port = useMemo(() => pausedConnection(companyId), [companyId, signIn]);
  return <List key={`${signIn}:${companyId}`} port={port} />;
}

function List({ port }: { port: PausedPort }) {
  const t = useTranslations("app.outreachPaused");
  const failure = useLocalizedFailure();
  const [view, setView] = useState<PausedView | null>(null);
  const [unread, setUnread] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [said, setSaid] = useState<{ good?: string; bad?: string }>({});
  const busy = useRef(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const now = await readPaused(port, 1, signal);
      setView(now);
      setUnread(false);
    } catch (err) {
      // A server without this list has nothing to show.
      if (!signal?.aborted) setUnread((err as { status?: unknown } | null)?.status !== 404);
    }
  }, [port]);
  useEffect(() => {
    const left = new AbortController();
    void load(left.signal);
    return () => left.abort();
  }, [load]);

  /** One press at a time; what was said before it goes. */
  const press = async (what: string, work: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setPending(what);
    setSaid({});
    try {
      await work();
    } finally {
      busy.current = false;
      setPending(null);
    }
  };
  const more = (shown: PausedView) => press("more", async () => {
    try {
      setView(await readMore(port, shown));
    } catch (err) {
      setSaid({ bad: failure(err, t("loadFailed")) });
    }
  });
  const resume = (shown: PausedView, item: PausedItem, name: string) => press(item.id, async () => {
    try {
      await port.resume(item.id);
      setView(without(shown, item.id));
      setSaid({ good: t("started", { name }) });
    } catch (err) {
      // A lost answer says nothing about the press: the list says how it stands.
      const now = await readPaused(port, shown.pages).catch(() => undefined);
      if (now !== undefined) setView(now);
      if (now && !now.items.some((i) => i.id === item.id)) setSaid({ good: t("gone", { name }) });
      else setSaid({ bad: failure(err, t("failed")) });
    }
  });

  if (unread) return (
    <Section title={t("title")} view="unread" testId="outreach-paused" className="mb-6">
      <Said bad={t("loadFailed")} />
      <Action busy={pending === "load"} onClick={() => void press("load", () => load())}>{t("retry")}</Action>
    </Section>
  );
  const empty = !view || (view.items.length === 0 && view.next === null);
  if (empty && !said.good && !said.bad) return null;
  return (
    <Section title={t("title")} help={empty ? undefined : t("help")} view={view} testId="outreach-paused" className="mb-6">
      <Said {...said} />
      {view && view.items.length > 0 && (
        <ul className="grid gap-3" style={{ listStyle: "none", margin: "12px 0 0", padding: 0 }}>
          {view.items.map((item) => (
            <Row key={item.id} item={item} canResume={view.canResume} busy={pending === item.id} held={pending !== null && pending !== item.id}
              onResume={(name) => void resume(view, item, name)} />
          ))}
        </ul>
      )}
      {view?.next && <div className="mt-3"><Action busy={pending === "more"} disabled={pending !== null && pending !== "more"} onClick={() => void more(view)}>{t("more")}</Action></div>}
    </Section>
  );
}

function Row({ item, canResume, busy, held, onResume }: {
  item: PausedItem; canResume: boolean; busy: boolean; /** Another press is on its way. */ held: boolean; onResume: (name: string) => void;
}) {
  const t = useTranslations("app.outreachPaused");
  const locale = useLocale();
  const id = useId();
  const name = item.name ?? item.email ?? t("noName");
  const facts = [
    item.step === null ? null : t("step", { n: item.step }),
    item.pausedAt && t("since", { when: formatDateTime(item.pausedAt, locale, { dateStyle: "medium", timeStyle: "short", timeZone: currentTimeZone() }) }),
  ].filter(Boolean);
  return (
    <li data-testid="outreach-paused-item" className="grid gap-1 min-w-0" style={{ padding: 12, borderRadius: 10, border: "1px solid var(--color-outline-variant)" }}>
      <p id={id} className="bv-body" style={{ margin: 0, fontWeight: 600, color: "var(--color-on-surface)" }}><bdi>{name}</bdi></p>
      {item.name && item.email && <p className="bv-caption" style={{ margin: 0 }}><bdi>{item.email}</bdi></p>}
      <p className="bv-caption" style={{ margin: 0 }}><bdi>{item.sequence}</bdi>{facts.map((f) => <span key={f}> · {f}</span>)}</p>
      <p className="bv-body" style={{ margin: 0, color: "var(--color-on-surface)" }} data-testid="outreach-paused-reason">{t(`reason.${item.reason ?? "unknown"}`)}</p>
      {item.resumable && <p className="bv-caption" style={{ margin: 0 }}>{t(canResume ? "resumeHelp" : "notNow")}</p>}
      {item.resumable && canResume && (
        <div className="mt-1"><Action primary busy={busy} disabled={held} labelledBy={id} onClick={() => onResume(name)}>{t(busy ? "starting" : "resume")}</Action></div>
      )}
    </li>
  );
}
