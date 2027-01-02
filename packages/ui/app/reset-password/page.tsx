"use client";
import { useLocalizedFailure } from "../../lib/localized-error";

import { useTranslations as useLegacyTranslations } from "next-intl";

import { Suspense, useState, useId, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { bidiIsolate } from "../../i18n/locales";
import { SUPPORT_EMAIL } from "../../lib/contact";
import { api } from "../../lib/api";
import { isDeadResetLink } from "../../lib/auth-errors";
import { PASSWORD_MAX, PASSWORD_MIN, unmetPasswordRules } from "../../lib/password-rules";

// ── Password-strength helpers ─────────────────────────────────────
function calcStrength(v: string): number {
  if (!v) return 0;
  let s = 0;
  if (v.length >= 8) s++;
  if (/[A-Z]/.test(v) && /[a-z]/.test(v)) s++;
  if (/\d/.test(v)) s++;
  if (/[^A-Za-z0-9]/.test(v)) s++;
  return Math.min(s, 4);
}

const STRENGTH_COLORS = [
  "#FF8A8A", // molten — 1 bar
  "#F59E0B", // ember  — 2 bars
  "#60A5FA", // arc    — 3 bars
  "#7DD3FC", // plasma — 4 bars
] as const;

// ── Field component ───────────────────────────────────────────────
function Field({
  label,
  type,
  value,
  onChange,
  placeholder,
  autoComplete,
  inputRef,
  describedBy,
}: {
  label: string;
  type: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  autoComplete?: string;
  inputRef?: React.Ref<HTMLInputElement>;
  /** The id of the note that says what is wrong with the value. */
  describedBy?: string;
}) {
  const fieldId = useId();
  return (
    <div>
      <label htmlFor={fieldId} className="block text-xs font-semibold mb-1.5 text-on-surface-variant uppercase tracking-wide">
        {label}
      </label>
      <input
        id={fieldId}
        ref={inputRef}
        aria-invalid={describedBy ? true : undefined}
        aria-describedby={describedBy}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        className="w-full px-4 py-2.5 rounded-xl text-sm outline-none transition-all"
        style={{
          background: "rgba(255,255,255,0.04)",
          border: "1px solid rgba(255,255,255,0.08)",
          color: "var(--color-on-surface)",
        }}
        onFocus={(e) => {
          e.currentTarget.style.border = "1px solid rgba(96,165,250,0.5)";
          e.currentTarget.style.boxShadow = "0 0 0 3px rgba(96,165,250,0.08)";
        }}
        onBlur={(e) => {
          e.currentTarget.style.border = "1px solid rgba(255,255,255,0.08)";
          e.currentTarget.style.boxShadow = "none";
        }}
      />
    </div>
  );
}

// ── Inner component (needs useSearchParams → must be in Suspense) ─
function ResetPasswordInner() {
  const describeFailure = useLocalizedFailure();
  const uiText = useLegacyTranslations("uiCopy");
  const t = useTranslations();
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  // A link without its token, or with one longer than the server takes, is dead before it is tried.
  const given = searchParams.get("token");
  const cutLink = given !== null && (given === "" || given.length > 256);
  const token = cutLink ? "" : given ?? "";

  // UI state: "request" when no token, "new-password" when token present
  const [view, setView] = useState<"request" | "new-password" | "done">(
    token ? "new-password" : "request",
  );

  // Re-check token whenever searchParams change (client navigation)
  useEffect(() => {
    if (token) { setLinkDead(false); setView("new-password"); }
  }, [token]);

  // ── request-email state ────────────────────────────────────────
  const [reqEmail, setReqEmail] = useState("");
  const [reqStatus, setReqStatus] = useState<"idle" | "loading" | "sent" | "error">("idle");
  const [reqError, setReqError] = useState<string | null>(null);
  const [mailDown, setMailDown] = useState(false);

  async function handleRequestSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!reqEmail.trim()) return;
    setReqError(null);
    setReqStatus("loading");
    try {
      const answer = await api.forgotPassword(reqEmail.trim());
      setMailDown(answer.mailDown === true);
      setReqStatus("sent");
    } catch (err) {
      setReqError(describeFailure(err, t("auth.errors.generic")));
      setReqStatus("error");
    }
  }

  // ── new-password state ─────────────────────────────────────────
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [status, setStatus] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const strength = calcStrength(password);
  // After a refusal the note stays, and shortens while the person types, until every rule is met.
  const [refused, setRefused] = useState(false);
  const unmet = refused ? unmetPasswordRules(password) : [];
  const passwordField = useRef<HTMLInputElement>(null);
  const rulesId = useId();

  // The link ended or was used: say so and offer the form for a new one. The keyboard goes with it.
  const [linkDead, setLinkDead] = useState(cutLink);
  const deadNote = useRef<HTMLDivElement>(null);
  useEffect(() => { if (linkDead) deadNote.current?.focus(); }, [linkDead]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (unmetPasswordRules(password).length) { setError(null); setRefused(true); passwordField.current?.focus(); return; }
    setRefused(false);
    if (password !== confirm) { setError(t("auth.validation.passwordsMismatch")); return; }
    if (!token) { setError(t("auth.validation.invalidResetLink")); return; }
    setError(null);
    setStatus("loading");
    try {
      await api.resetPassword(token, password);
      setStatus("done");
      setView("done");
      // replace — consumed token; back-button shouldn't re-fire reset.
      setTimeout(() => router.replace("/login"), 2500);
    } catch (err) {
      if (isDeadResetLink(err)) {
        setPassword("");
        setConfirm("");
        setRefused(false);
        setStatus("idle");
        setReqStatus("idle");
        setLinkDead(true);
        setView("request");
        // Without the dead link in the address, a reload stays at the form for a new one.
        router.replace("/reset-password");
        return;
      }
      setError(describeFailure(err, t("auth.errors.generic")));
      setStatus("error");
    }
  }

  // ── Shared left panel ──────────────────────────────────────────
  const LeftPanel = (
    <div
      className="hidden lg:flex flex-col justify-between w-[42%] p-12 relative overflow-hidden"
      style={{
        background: "linear-gradient(160deg, #06070A 0%, #0B0D12 60%, #0B1120 100%)",
        borderInlineEnd: "1px solid rgba(255,255,255,0.06)",
      }}
    >
      {/* Background glows */}
      <div
        className="absolute -top-32 -left-32 w-96 h-96 rounded-full opacity-10 blur-3xl pointer-events-none"
        style={{ background: "radial-gradient(circle, #3B82F6, transparent)" }}
      />
      <div
        className="absolute bottom-0 right-0 w-80 h-80 rounded-full opacity-8 blur-3xl pointer-events-none"
        style={{ background: "radial-gradient(circle, #2563EB, transparent)" }}
      />
      <div
        className="absolute inset-0 opacity-[0.025] pointer-events-none"
        style={{
          backgroundImage: "radial-gradient(circle, #ffffff 1px, transparent 1px)",
          backgroundSize: "28px 28px",
        }}
      />

      {/* Logo */}
      <div className="relative z-10 flex items-center gap-3">
        <div
          className="w-9 h-9 rounded-xl flex-shrink-0"
          style={{
            backgroundColor: "var(--color-background)",
            backgroundImage: "url(/braavolabs-logo.png), linear-gradient(135deg, #3B82F6, #2563EB)",
            backgroundSize: "cover, cover",
            backgroundPosition: "center, center",
          }}
          aria-label="Braavolabs"
          role="img"
        />
        <span className="font-headline font-bold text-base text-on-surface">Braavolabs</span>
      </div>

      {/* Emblem */}
      <div className="relative z-10 flex-1 flex items-center justify-center">
        <div className="relative w-[min(58%,280px)] aspect-square">
          <div
            className="absolute inset-[-16%] rounded-full animate-pulse-glow pointer-events-none"
            style={{
              background:
                "radial-gradient(circle, rgba(59,130,246,0.35), rgba(59,130,246,0.08) 40%, transparent 68%)",
              filter: "blur(12px)",
            }}
          />
          <div
            className="relative w-full h-full animate-float"
            style={{
              backgroundImage: "url(/braavolabs-logo.png)",
              backgroundSize: "contain",
              backgroundPosition: "center",
              backgroundRepeat: "no-repeat",
              WebkitMask: "radial-gradient(circle, #000 70%, transparent 80%)",
              mask: "radial-gradient(circle, #000 70%, transparent 80%)",
              filter: "drop-shadow(0 0 26px rgba(59,130,246,0.35))",
            }}
            aria-label={uiText("mfac2ec3661ab")}
            role="img"
          />
        </div>
      </div>

      {/* Prop copy */}
      <div className="relative z-10">
        <p
          className="font-headline font-extrabold uppercase tracking-tight"
          style={{ fontSize: "clamp(18px,2vw,28px)", lineHeight: 1.15, maxWidth: "16ch", color: "var(--color-on-surface)" }}
        >{uiText("m147a465a4bab")}{" "}
          <span className="gradient-text">{uiText("m8f3667a853a6")}</span>
          {" "}{uiText("m5a9acd6bb595")}</p>
        <p className="text-xs mt-2 text-on-surface-variant">{t("auth.brandPanel.footer")}</p>
      </div>
    </div>
  );

  // ── Render ─────────────────────────────────────────────────────
  return (
    <div className="flex min-h-screen" style={{ background: "var(--color-background)" }}>
      {LeftPanel}

      {/* Right form panel */}
      <div
        className="flex-1 flex items-center justify-center p-8 overflow-y-auto"
        style={{ background: "var(--color-surface)", minHeight: "100vh" }}
      >
        <div className="w-full max-w-[420px] animate-fade-in">
          {/* Mobile logo */}
          <div className="lg:hidden flex items-center gap-3 mb-8">
            <div
              className="w-8 h-8 rounded-lg flex-shrink-0"
              style={{
                backgroundColor: "var(--color-background)",
                backgroundImage: "url(/braavolabs-logo.png), linear-gradient(135deg, #3B82F6, #2563EB)",
                backgroundSize: "cover, cover",
                backgroundPosition: "center, center",
              }}
              aria-label="Braavolabs"
              role="img"
            />
            <span className="font-headline font-bold text-on-surface">Braavolabs</span>
          </div>

          {/* ── View: request email ──────────────────────────── */}
          {view === "request" && (
            <div>
              <p className="text-xs font-semibold uppercase tracking-widest text-primary mb-2">{uiText("m07683a6b25da")}</p>
              <h1 className="font-headline font-bold text-2xl text-on-surface mb-2">
                {t("auth.reset.title")}
              </h1>
              <p className="text-sm text-on-surface-variant mb-7">{uiText("m324fa44bdbfe")}</p>

              {reqStatus === "sent" ? (
                <div className="text-center py-8">
                  <div
                    className="w-14 h-14 rounded-full flex items-center justify-center mx-auto mb-4"
                    style={{
                      background: "rgba(96,165,250,0.12)",
                      border: "1px solid rgba(96,165,250,0.3)",
                    }}
                  >
                    <span className="material-symbols-outlined text-3xl text-primary">{mailDown ? "error" : "mark_email_read"}</span>
                  </div>
                  <h2 className="font-headline font-bold text-lg text-on-surface mb-2">
                    {t(mailDown ? "auth.forgot.downTitle" : "auth.forgot.successTitle")}
                  </h2>
                  {/* Either text is shown to everybody, so that it tells nobody whether the address has an account. */}
                  {!mailDown && <p className="text-sm text-on-surface-variant mb-3">{t("auth.forgot.successDesc")}</p>}
                  <p className="text-sm text-on-surface-variant mb-6">{t(mailDown ? "auth.forgot.down" : "auth.forgot.noMail", { email: bidiIsolate(SUPPORT_EMAIL, locale) })}</p>
                  <a
                    href="/login"
                    className="text-sm font-semibold text-primary hover:opacity-80 transition-opacity"
                  >
                    {t("auth.reset.back")}
                  </a>
                </div>
              ) : (
                <form onSubmit={handleRequestSubmit} className="space-y-4" noValidate>
                  {linkDead && (
                    <div
                      ref={deadNote}
                      role="alert"
                      tabIndex={-1}
                      className="px-4 py-3 rounded-xl text-sm text-on-surface"
                      style={{ background: "rgba(245,158,11,0.10)", border: "1px solid rgba(245,158,11,0.35)" }}
                    >
                      {t("auth.reset.linkDead")}
                    </div>
                  )}
                  {reqError && (
                    <div
                      className="px-4 py-3 rounded-xl text-sm"
                      style={{
                        background: "rgba(255,138,138,0.08)",
                        border: "1px solid rgba(255,138,138,0.2)",
                        color: "var(--color-error)",
                      }}
                    >
                      {reqError}
                    </div>
                  )}

                  <Field
                    label={t("auth.fields.email")}
                    type="email"
                    value={reqEmail}
                    onChange={setReqEmail}
                    placeholder={t("auth.fields.emailPlaceholder")}
                    autoComplete="email"
                  />

                  <button
                    type="submit"
                    disabled={reqStatus === "loading"}
                    className="btn-primary w-full justify-center py-3 rounded-xl text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {reqStatus === "loading" ? (
                      <>
                        <span className="material-symbols-outlined text-base animate-spin">progress_activity</span>{uiText("m1d7390708d7e")}</>
                    ) : (
                      <>
                        <span className="material-symbols-outlined text-base">send</span>{uiText("mf28e1b2646a8")}</>
                    )}
                  </button>

                  <div className="text-center pt-1">
                    <a href="/login" className="text-xs text-on-surface-variant hover:text-primary transition-colors">
                      {t("auth.reset.back")}
                    </a>
                  </div>
                </form>
              )}
            </div>
          )}

          {/* ── View: set new password ───────────────────────── */}
          {view === "new-password" && (
            <div>
              <p className="text-xs font-semibold uppercase tracking-widest text-primary mb-2">{uiText("m07683a6b25da")}</p>
              <h1 className="font-headline font-bold text-2xl text-on-surface mb-2">{uiText("m05680974f084")}</h1>
              <p className="text-sm text-on-surface-variant mb-7">
                {t("auth.reset.subtitle")}
              </p>

              {error && (
                <div
                  className="px-4 py-3 rounded-xl text-sm mb-4"
                  style={{
                    background: "rgba(255,138,138,0.08)",
                    border: "1px solid rgba(255,138,138,0.2)",
                    color: "var(--color-error)",
                  }}
                >
                  {error}
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-4" noValidate>
                <div>
                  <Field
                    label={t("auth.fields.password")}
                    type="password"
                    value={password}
                    onChange={setPassword}
                    placeholder={t("auth.reset.newPasswordPlaceholder")}
                    autoComplete="new-password"
                    inputRef={passwordField}
                    describedBy={unmet.length ? rulesId : undefined}
                  />
                  {unmet.length > 0 && (
                    <div id={rulesId} role="alert" className="mt-2 text-sm" style={{ color: "var(--color-error)" }}>
                      <p>{t("auth.validation.rules.intro")}</p>
                      <ul className="list-disc" style={{ paddingInlineStart: 20 }}>
                        {unmet.map((rule) => (
                          <li key={rule}>{t(`auth.validation.rules.${rule}`, { n: rule === "max" ? PASSWORD_MAX : PASSWORD_MIN })}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {/* Strength meter */}
                  {password && (
                    <div className="mt-2">
                      <div className="flex gap-1.5 mb-1">
                        {[0, 1, 2, 3].map((i) => (
                          <div
                            key={i}
                            className="flex-1 h-1 rounded-full transition-all duration-300"
                            style={{
                              background:
                                i < strength
                                  ? STRENGTH_COLORS[Math.max(0, strength - 1)]
                                  : "rgba(255,255,255,0.06)",
                            }}
                          />
                        ))}
                      </div>
                      {strength > 0 && (
                        <p className="text-xs text-on-surface-variant">
                          {["Weak", "Fair", "Good", "Strong"][strength - 1]}
                        </p>
                      )}
                    </div>
                  )}
                </div>

                <Field
                  label={uiText("ma6ae80e38b9d")}
                  type="password"
                  value={confirm}
                  onChange={setConfirm}
                  placeholder={t("auth.reset.confirmPasswordPlaceholder")}
                  autoComplete="new-password"
                />

                <button
                  type="submit"
                  disabled={status === "loading"}
                  className="btn-primary w-full justify-center py-3 rounded-xl text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {status === "loading" ? (
                    <>
                      <span className="material-symbols-outlined text-base animate-spin">progress_activity</span>
                      {t("auth.reset.loading")}
                    </>
                  ) : (
                    <>
                      <span className="material-symbols-outlined text-base">lock_reset</span>
                      {t("auth.reset.submit")}
                    </>
                  )}
                </button>
              </form>
            </div>
          )}

          {/* ── View: success ────────────────────────────────── */}
          {view === "done" && (
            <div className="text-center py-8">
              <div
                className="w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-5"
                style={{
                  background: "rgba(96,165,250,0.12)",
                  border: "1px solid rgba(96,165,250,0.3)",
                }}
              >
                <span className="material-symbols-outlined text-4xl text-primary">verified</span>
              </div>
              <p className="text-xs font-semibold uppercase tracking-widest text-primary mb-2">{uiText("m39a7ff600af8")}</p>
              <h2 className="font-headline font-bold text-xl text-on-surface mb-2">
                {t("auth.reset.successTitle")}
              </h2>
              <p className="text-sm text-on-surface-variant mb-8">
                {t("auth.reset.successDesc")}
              </p>
              <a
                href="/login"
                className="btn-primary inline-flex justify-center py-3 px-6 rounded-xl text-sm font-semibold"
              >
                <span className="material-symbols-outlined text-base">login</span>{uiText("mf83f38e42411")}</a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense
      fallback={
        <div
          className="flex min-h-screen items-center justify-center"
          style={{ background: "var(--color-background)" }}
        />
      }
    >
      <ResetPasswordInner />
    </Suspense>
  );
}
