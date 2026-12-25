"use client";
/**
 * OTO-02: which companies the outside program of a connection may ask for an approval. A person makes the key, sees it
 * once, replaces it or takes it back. The guide for the program's side is docs/outside-approval-asks.md.
 */
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { API_BASE, api, type OutsideAskCompany } from "../../lib/api";
import { Modal } from "../cost/CostConsentDialog";
import { returnFocus } from "../cost/useCostConsent";

const text = { margin: 0, color: "var(--color-on-surface)", fontSize: 14, lineHeight: 1.5, overflowWrap: "anywhere" } as const;
const mono = { ...text, fontFamily: "var(--font-mono, monospace)", fontSize: 13, userSelect: "all" } as const;
const button = { minHeight: 44, flex: "1 1 140px", whiteSpace: "normal" } as const;
type Change = { kind: "grant" | "revoke"; company: OutsideAskCompany };

export function OutsideAsks({ token, connectionId }: { token: string; connectionId: string }) {
  const t = useTranslations("app.connections");
  const surface = useTranslations("surface");
  const [state, setState] = useState<{ source: string; companies: OutsideAskCompany[] } | null>(null);
  const [asked, setAsked] = useState<Change | null>(null);
  const [shown, setShown] = useState<{ companyId: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<"load" | "change" | null>(null);
  // The session is renewed while the page is open; a key that is shown only once must not go away with it.
  const session = useRef(token);
  session.current = token;

  // The keyboard goes back to the button that asked. After a change that button can be gone or switched off: then to what is said here.
  const opener = useRef<HTMLElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // The button itself, not the focused element: Safari does not focus a button that is clicked.
  const open = (next: Change, from: HTMLElement) => { opener.current = from; setAsked(next); };
  useEffect(() => {
    if (asked || busy || !opener.current) return;
    returnFocus(opener.current.isConnected ? opener.current : heading.current);
    opener.current = null;
  }, [asked, busy]);

  useEffect(() => {
    let here = true;
    setState(null); setShown(null); setAsked(null); setFailed(null);
    api.outsideAsks(session.current, connectionId).then((s) => { if (here) setState(s); }, () => { if (here) setFailed("load"); });
    return () => { here = false; };
  }, [connectionId]);

  async function change({ kind, company }: Change) {
    if (busy) return;
    setAsked(null); setBusy(true); setFailed(null); setShown(null);
    try {
      if (kind === "grant") setShown({ companyId: company.companyId, key: (await api.grantOutsideAsks(session.current, connectionId, company.companyId)).secret });
      else await api.revokeOutsideAsks(session.current, connectionId, company.companyId);
      setState((s) => s && { ...s, companies: s.companies.map((c) => (c.companyId === company.companyId ? { ...c, active: kind === "grant" } : c)) });
    } catch { setFailed("change"); }
    setBusy(false);
  }

  return (
    <section data-testid="outside-asks" className="px-5 py-4" style={{ display: "grid", gap: 10 }}>
      <h3 ref={heading} tabIndex={-1} style={{ ...text, fontWeight: 600 }}>{t("asksTitle")}</h3>
      <p style={{ ...text, fontSize: 13, color: "var(--color-on-surface-variant)" }}>{t("asksBody")}</p>
      {state?.companies.length === 0 && <p style={text}>{t("asksNone")}</p>}
      {state?.companies.map((company) => (
        <div key={company.companyId} data-testid={`outside-asks-${company.companyId}`} style={{ display: "grid", gap: 6 }}>
          <p style={text}><bdi style={{ fontWeight: 600 }}>{company.name}</bdi> · {t(company.active ? "asksActive" : "asksInactive")}</p>
          {company.active && (
            <>
              <p style={text}>{t("asksAddress")}: <bdi dir="ltr" style={mono}>{new URL(API_BASE).origin}{company.path}</bdi></p>
              <p style={text}>{t("asksSource")}: <bdi dir="ltr" style={mono}>{state.source}</bdi></p>
            </>
          )}
          {shown?.companyId === company.companyId && (
            <div role="status" style={{ display: "grid", gap: 4 }}>
              <p style={{ ...text, fontWeight: 600 }}>{t("asksSecret")}</p>
              <code dir="ltr" data-testid="outside-asks-key" style={mono}>{shown.key}</code>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} className="bv-btn bv-btn-ghost disabled:opacity-50" style={button}
              onClick={(e) => { const next = { kind: "grant", company } as const; if (company.active) open(next, e.currentTarget); else void change(next); }}>
              {t(company.active ? "asksReplace" : "asksCreate")}
            </button>
            {company.active && (
              <button type="button" disabled={busy} className="bv-btn bv-btn-danger disabled:opacity-50" style={button} onClick={(e) => open({ kind: "revoke", company }, e.currentTarget)}>
                {t("asksRevoke")}
              </button>
            )}
          </div>
        </div>
      ))}
      {failed && <p role="alert" style={{ ...text, color: "var(--bv-status-failed)" }}>{failed === "load" ? surface("loadFailed") : t("asksFailed")}</p>}
      {asked && (
        <Modal title={t(asked.kind === "grant" ? "asksReplace" : "asksRevoke")} icon="key" testId="outside-asks-dialog" onClose={() => setAsked(null)}>
          <p style={{ ...text, fontWeight: 600 }}><bdi>{asked.company.name}</bdi></p>
          <p style={text}>{t(asked.kind === "grant" ? "asksReplaceAsk" : "asksRevokeAsk")}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="bv-btn bv-btn-ghost" style={button} onClick={() => setAsked(null)}>{t("cancel")}</button>
            <button type="button" className={`bv-btn ${asked.kind === "grant" ? "bv-btn-primary" : "bv-btn-danger"}`} style={button} onClick={() => void change(asked)}>
              {t(asked.kind === "grant" ? "asksReplace" : "asksRevoke")}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}
