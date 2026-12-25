"use client";
/** GUV-01: switching the second step on and off, and its recovery codes (docs/sign-in-security.md). */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { qrPath } from "../lib/qr";
import { secondStepApi, secondStepErrorKey, type SecondStepState } from "../lib/second-step";
import { captureAuthSession, isAuthSessionCurrent, useAppStore, type AuthSessionSnapshot } from "../lib/store";
import { ApiRequestError } from "../lib/api";
import { CodeField } from "./SecondStepForm";

export type SecondStepView =
  | { at: "idle" | "password" | "renew" | "off" }
  | { at: "key"; key: string; link: string }
  /** The one moment in which the codes are known. */
  | { at: "codes"; codes: string[] };

const INPUT = "w-full min-h-11 px-3.5 py-2.5 rounded-xl text-base outline-none bg-surface-container border border-outline-variant/30 text-on-surface focus:border-primary/50 transition-colors";

function Qr({ text, label }: { text: string; label: string }) {
  const drawing = qrPath(text);
  if (!drawing) return null;
  // Dark on white in both themes: a camera needs it.
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${drawing.width} ${drawing.width}`} width="208" height="208" shapeRendering="crispEdges"
      className="rounded-xl max-w-full h-auto" style={{ background: "#fff" }}>
      <path d={drawing.path} fill="#000" />
    </svg>
  );
}

function save(codes: string[]) {
  const url = URL.createObjectURL(new Blob([`${codes.join("\n")}\n`], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "braavolabs-recovery-codes.txt";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function SecondStepPanel({ state, view, busy, error, onView, onSend }: {
  state: SecondStepState; view: SecondStepView; busy: boolean; error: string | null;
  onView: (view: SecondStepView) => void;
  /** What stands in the field of this view. */
  onSend: (value: string) => void;
}) {
  const t = useTranslations("auth.secondStep");
  const id = useId();
  const [value, setValue] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [copied, setCopied] = useState<"copied" | "copyFailed" | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef(view.at);
  useEffect(() => {
    if (shown.current === view.at) return;
    shown.current = view.at;
    setValue("");
    setRecovery(false);
    setCopied(null);
    // The pressed button goes away. Views with a field focus it themselves.
    if (view.at === "idle" || view.at === "codes" || (view.at === "off" && !state.codeNeeded)) heading.current?.focus();
  }, [view.at, state.codeNeeded]);
  // A code that was refused is no use a second time.
  useEffect(() => { if (error) setValue(""); }, [error]);

  const send = (event: FormEvent) => { event.preventDefault(); if (busy) return; onSend(value.trim()); setValue(""); };
  const text = error && t(error);
  const alert = <p role="alert" className="text-sm text-error empty:hidden">{text}</p>;
  const form = (children: ReactNode, button: string, danger = false) => (
    <form onSubmit={send} noValidate className="flex flex-col gap-4 mt-4 max-w-md">
      {children}
      <div className="flex flex-wrap gap-3">
        <button type="submit" className={`bv-btn ${danger ? "bv-btn-danger" : "bv-btn-primary"} min-h-11`} aria-disabled={busy}>{t(busy ? "busy" : button)}</button>
        <button type="button" className="bv-btn bv-btn-ghost min-h-11" onClick={() => onView({ at: "idle" })}>{t("cancel")}</button>
      </div>
    </form>
  );
  const note = (key: string) => <p className="text-sm text-on-surface">{t(key)}</p>;
  const other = () => { setRecovery(!recovery); setValue(""); };
  const copy = async (what: string) => {
    try {
      await navigator.clipboard.writeText(what);
      setCopied("copied");
    } catch {
      setCopied("copyFailed");
    }
  };
  const copyStatus = <p role="status" className="text-sm text-on-surface-variant min-h-5">{copied && t(copied)}</p>;

  return (
    <section aria-labelledby={`${id}-title`} className="mt-6 pt-6 border-t border-outline-variant/20" data-testid="second-step-settings">
      <h3 id={`${id}-title`} ref={heading} tabIndex={-1} className="text-sm font-medium text-on-surface outline-none">{t("title")}</h3>
      <p className="bv-caption mt-0.5" data-testid="second-step-state">
        {state.on ? t("isOn", { count: state.recoveryCodesLeft }) : t("isOff")}
      </p>
      {state.on && state.recoveryCodesLeft < 3 && view.at === "idle" && <p className="text-sm text-on-surface mt-2">{t("fewCodes")}</p>}

      {view.at === "idle" && (
        <>
          <div className="flex flex-wrap gap-3 mt-3">
            {state.on ? <>
              <button type="button" className="bv-btn bv-btn-ghost min-h-11" onClick={() => onView({ at: "renew" })}>{t("renew")}</button>
              <button type="button" className="bv-btn bv-btn-danger min-h-11" onClick={() => onView({ at: "off" })}>{t("turnOff")}</button>
            </> : (
              <button type="button" className="bv-btn bv-btn-primary min-h-11" aria-disabled={busy}
                onClick={() => { if (busy) return; if (state.password) onView({ at: "password" }); else onSend(""); }}>{t(busy ? "busy" : "turnOn")}</button>
            )}
          </div>
          <div className="mt-2">{alert}</div>
        </>
      )}

      {view.at === "password" && form(<>
        <div>
          <label htmlFor={`${id}-password`} className="text-sm font-medium text-on-surface mb-1.5 block">{t("password")}</label>
          <input id={`${id}-password`} type="password" autoComplete="current-password" autoFocus className={INPUT} value={value}
            aria-invalid={error ? true : undefined} aria-describedby={`${id}-password-error`} onChange={(e) => setValue(e.target.value)} />
        </div>
        <div id={`${id}-password-error`}>{alert}</div>
      </>, "next")}

      {view.at === "key" && form(<>
        {note("scan")}
        <Qr text={view.link} label={t("qr")} />
        <div>
          <p className="text-sm font-medium text-on-surface mb-1.5">{t("manual")}</p>
          <code dir="ltr" className="block text-sm break-all text-on-surface">{view.key.replace(/(.{4})(?=.)/g, "$1 ")}</code>
          <div className="flex flex-wrap gap-3 mt-2">
            <button type="button" className="bv-btn bv-btn-ghost min-h-11" onClick={() => void copy(view.key)}>{t("copy")}</button>
            <a href={view.link} className="bv-btn bv-btn-ghost min-h-11">{t("openApp")}</a>
          </div>
          {copyStatus}
        </div>
        <CodeField recovery={false} value={value} onChange={setValue} error={text} label={t("firstCode")} />
      </>, "turnOn")}

      {view.at === "codes" && (
        <div className="flex flex-col gap-4 mt-4 max-w-md">
          {note("codesNote")}
          <ul dir="ltr" aria-label={t("codesTitle")} className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm text-on-surface" data-testid="recovery-codes">
            {view.codes.map((code) => <li key={code}><code>{code}</code></li>)}
          </ul>
          <div className="flex flex-wrap gap-3">
            <button type="button" className="bv-btn bv-btn-ghost min-h-11" onClick={() => void copy(view.codes.join("\n"))}>{t("copy")}</button>
            <button type="button" className="bv-btn bv-btn-ghost min-h-11" onClick={() => save(view.codes)}>{t("download")}</button>
            <button type="button" className="bv-btn bv-btn-primary min-h-11" onClick={() => onView({ at: "idle" })}>{t("saved")}</button>
          </div>
          {copyStatus}
        </div>
      )}

      {view.at === "renew" && form(<>
        {note("renewNote")}
        <CodeField recovery={recovery} value={value} onChange={setValue} error={text} onSwitch={other} />
      </>, "renew")}

      {view.at === "off" && form(<>
        {note("offNote")}
        {state.codeNeeded ? <CodeField recovery={recovery} value={value} onChange={setValue} error={text} onSwitch={other} /> : alert}
      </>, "turnOff", true)}
    </section>
  );
}

/** Codes that nobody has confirmed as saved, in memory only: another tab of the settings must not lose them. */
let unsaved: { session: AuthSessionSnapshot; codes: string[] } | null = null;
/** The card on the page, for codes that arrive after another one asked for them. */
let arrived: (() => void) | null = null;
const askBeforeLeaving = (event: BeforeUnloadEvent) => event.preventDefault();
function keep(codes: typeof unsaved) {
  unsaved = codes;
  if (codes) window.addEventListener("beforeunload", askBeforeLeaving);
  else window.removeEventListener("beforeunload", askBeforeLeaving);
}
function unsavedCodes(): string[] | null {
  if (unsaved && !isAuthSessionCurrent(unsaved.session)) keep(null);
  return unsaved?.codes ?? null;
}

/** Nothing while the server does not offer it. */
export default function SecondStepCard({ token }: { token: string }) {
  const [state, setState] = useState<SecondStepState | null>(null);
  const [view, setView] = useState<SecondStepView>(() => {
    const codes = unsavedCodes();
    return codes ? { at: "codes", codes } : { at: "idle" };
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const load = useCallback(async () => {
    try {
      // The newest one: the token of this page may have been renewed while a request ran.
      const next = await secondStepApi.state(useAppStore.getState().token ?? token);
      if (here.current) setState(next);
      return next;
    } catch {
      // Off, or not reachable: the card stays as it was.
      return null;
    }
  }, [token]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const show = () => {
      const codes = unsavedCodes();
      if (codes) setView({ at: "codes", codes });
      void load();
    };
    arrived = show;
    return () => { if (arrived === show) arrived = null; };
  }, [load]);
  if (!state) return null;

  function show(next: SecondStepView) {
    if (next.at === "idle") keep(null);
    setError(null);
    setView(next);
  }

  /** What the button of each view does, and the view that follows. */
  async function next(value: string): Promise<SecondStepView> {
    switch (view.at) {
      case "idle":
      case "password": return { at: "key", ...await secondStepApi.setUp(token, value || undefined) };
      case "key": return { at: "codes", codes: (await secondStepApi.confirm(token, value)).recoveryCodes };
      case "renew": return { at: "codes", codes: (await secondStepApi.renew(token, value)).recoveryCodes };
      case "off": await secondStepApi.off(token, value || undefined); return { at: "idle" };
      case "codes": return { at: "idle" };
    }
  }

  async function send(value: string) {
    if (!value && (view.at === "key" || view.at === "renew" || (view.at === "off" && state?.codeNeeded))) return setError("wrong");
    if (!value && view.at === "password") return setError("wrongPassword");
    setBusy(true);
    setError(null);
    const session = captureAuthSession();
    try {
      const after = await next(value);
      if (after.at === "codes") keep({ session, codes: after.codes });
      if (!here.current) return arrived?.();
      show(after);
      // What the answer says is true at once, also when the state cannot be read now.
      if (view.at === "key" || view.at === "renew") setState((old) => old && { ...old, on: true, recoveryCodesLeft: after.at === "codes" ? after.codes.length : 0, codeNeeded: true });
      if (view.at === "off") setState((old) => old && { ...old, on: false, recoveryCodesLeft: 0, codeNeeded: false });
      await load();
    } catch (err) {
      if (!here.current) return;
      let key = secondStepErrorKey(err);
      // There is no recovery code to use yet.
      if (key === "tooMany" && !state?.on) key = "unavailable";
      // These end the view: the person starts again from what is true now. A lost answer may have switched it on.
      const unclear = !(err instanceof ApiRequestError && err.status < 500);
      const lost = (view.at === "key" && (unclear || key === "changed")) || (view.at === "renew" && unclear);
      // Ten minutes after a recovery code a code is needed again: the field comes back.
      const now = lost || key === "changed" || key === "setupExpired" || (key === "wrong" && !state?.codeNeeded) ? await load() : null;
      if (!here.current) return;
      if (lost && now?.on) key = "codesUnseen";
      if (key === "changed" || key === "setupExpired" || key === "codesUnseen") setView({ at: "idle" });
      setError(key);
    } finally {
      if (here.current) setBusy(false);
    }
  }

  return <SecondStepPanel state={state} view={view} busy={busy} error={error} onView={show} onSend={(value) => void send(value)} />;
}
