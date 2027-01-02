"use client";
import { useLocalizedFailure } from "../../lib/localized-error";

import { useTranslations as useRuntimeTranslations } from "next-intl";

import { useLocale as useDisplayLocale } from "next-intl";
import { formatDateTime as formatDisplayDateTime, currentTimeZone as displayTimeZone } from "../../i18n/locales";

import { useTranslations as useLegacyTranslations } from "next-intl";


import { useEffect, useState, useRef } from "react";
import { useTranslations } from "next-intl";
import AppSubscribeBox, { appSubscribeCopy } from "../../components/plan/AppSubscribeBox";
import PaymentFailedNotice from "../../components/plan/PaymentFailedNotice";
import PlanSummaryCard from "../../components/plan/PlanSummaryCard";
import { subscriptionLine, subscriptionLineText, guardPlanView, planUnavailable, stripeBlocked, paymentNotice, type EntitlementView } from "../../lib/subscription-line";
import TeamSeatsPanel from "../../components/plan/TeamSeatsPanel";
import { planLabelView, showAppSubscribeBox } from "../../lib/plan-gate";
import { api } from "../../lib/api";
import { useAuthGuard } from "../../lib/useAuthGuard";
import { openBillingPortal } from "../../lib/billing-portal";
import {
  PLAN_LIMITS as SHARED_PLAN_LIMITS,
  PLAN_PRICING,
  normalizePlanForEntitlement,
} from "@ai-company-os/core";

// Display-friendly compatibility summary. Checkout cards below enumerate only
// PLAN_ORDER's two canonical new-sale plans.
const PLAN_LIMITS: Record<string, { runs: number; companies: number; channels: number; connectedAutomations: number }> =
  Object.fromEntries(
    (Object.keys(SHARED_PLAN_LIMITS) as Array<keyof typeof SHARED_PLAN_LIMITS>).map((plan) => {
      const l = SHARED_PLAN_LIMITS[plan];
      return [plan, { runs: l.maxRunsPerMonth, companies: l.maxCompanies, channels: l.channels.length, connectedAutomations: l.maxConnectedAutomations }];
    })
  );

// Animate a progress bar from 0 → target width on mount
function UsageBar({ pct, warn }: { pct: number; warn: boolean }) {
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const t = setTimeout(() => {
      if (barRef.current) barRef.current.style.width = `${pct}%`;
    }, 200);
    return () => clearTimeout(t);
  }, [pct]);
  return (
    <div className="h-[10px] rounded-[6px] overflow-hidden border border-outline-variant" style={{ background: "var(--color-surface-container-lowest)" }}>
      <div
        ref={barRef}
        className="h-full rounded-[6px] transition-[width] duration-[1000ms]"
        style={{
          width: "0%",
          background: warn
            ? "linear-gradient(90deg, var(--bv-status-running), var(--bv-status-failed))"
            : "linear-gradient(90deg, var(--color-primary), var(--color-secondary))",
        }}
      />
    </div>
  );
}

export default function BillingPage() {
  const describeFailure = useLocalizedFailure();
  const runtimeCopy = useRuntimeTranslations("runtime");
  const displayLocale = useDisplayLocale();
  const uiText = useLegacyTranslations("uiCopy");
  const t = useTranslations();
  const publicCopy = useTranslations("publicPreview");
  const { token, hydrated } = useAuthGuard();
  const [usage, setUsage] = useState<any>(null);
  const [subscription, setSubscription] = useState<any>(null);
  const [stripeRefused, setStripeRefused] = useState(false);
  const [entitlement, setEntitlement] = useState<EntitlementView | null>(null);
  const [upgradeLoading, setUpgradeLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [portalLoading, setPortalLoading] = useState(false);
  const portalBusy = useRef(false);

  useEffect(() => {
    if (!hydrated || !token) return;
    Promise.all([
      api.billingUsage(token).catch(() => null),
      api.billingSubscription(token).then(s => { setStripeRefused(false); return s; }, e => { setStripeRefused(stripeBlocked(e)); return null; }),
      api.billingEntitlement(token).catch(() => null),
    ]).then(([u, s, e]) => {
      setUsage(u);
      setSubscription(s);
      setEntitlement(e);
      setLoading(false);
    });
  }, [token, hydrated]);

  if (!hydrated || !token) return (
    <div className="flex items-center justify-center min-h-[60vh]">
      <div className="w-6 h-6 border-2 rounded-full animate-spin border-primary/30" style={{ borderTopColor: "var(--color-primary)" }} />
    </div>
  );

  const plan = normalizePlanForEntitlement(usage?.plan);
  const limits = PLAN_LIMITS[plan] ?? PLAN_LIMITS.MANUAL_REVIEW;
  // BRA-273: the internal entitlement code (MANUAL_REVIEW) is never shown. No subscription = "No subscription", no ACTIVE
  // badge, no run telemetry; the Subscribe-in-the-app box sits directly under the plan card.
  // BRA-274: a failed/late read of either subscription record never turns into "No subscription" (a paying user must not see the unsubscribed screen).
  const planView = guardPlanView(planLabelView(usage != null, usage?.plan), { subscription: subscription != null, entitlement: entitlement != null });
  const unavailable = planUnavailable(planView, !loading);
  const planName = planView.kind === "named" ? planView.name : planView.kind === "none" ? t("app.billing.noSubscription") : "—";
  const showSubscribeBox = showAppSubscribeBox(usage != null, usage?.plan) && subscription != null && entitlement != null;
  // BRA-274: source and end date come from the records (Stripe + entitlement ledger); no record, no line.
  const line = subscriptionLine({ stripe: subscription?.subscription, entitlement, planNamed: planView.kind === "named", planNone: planView.kind === "none" });
  // N074a: the plan that is off is not "no subscription", it has not ended, and the app sells no second one meanwhile.
  const payment = paymentNotice({ stripe: subscription?.subscription, entitlement, planNone: planView.kind === "none" });
  const renewalText = line && !payment
    ? subscriptionLineText(line, t, (iso) => formatDisplayDateTime(iso, displayLocale, { timeZone: displayTimeZone(), dateStyle: "medium" }))
    : null;

  // Web checkout is hidden (BRA-006): subscriptions are sold in the iOS app. The
  // handler and the API endpoint stay for the day web checkout is enabled again.
  async function handleUpgrade(target: "INDIVIDUAL" | "TEAM") {
    setUpgradeLoading(true);
    setErrorMsg(null);
    try {
      const { url } = await api.billingCheckout(token!, target);
      window.location.href = url;
    } catch (err) {
      setErrorMsg(describeFailure(err));
    }
    setUpgradeLoading(false);
  }

  // BRA-326: go to the portal only for an absolute https address; otherwise stay here and say so.
  async function handlePortal() {
    if (portalBusy.current) return;
    portalBusy.current = true;
    setPortalLoading(true);
    setErrorMsg(null);
    const navigated = await openBillingPortal({
      request: () => api.billingPortal(token!),
      navigate: (url) => { window.location.href = url; },
      fail: (err) => setErrorMsg(describeFailure(err, t("app.billing.portalUnavailable"))),
    });
    if (!navigated) { portalBusy.current = false; setPortalLoading(false); }
  }

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8 animate-fade-in">

      {/* Page head */}
      <div className="bv-page-head mb-6">
        <div>
          <p className="bv-micro text-on-surface-variant mb-1">{uiText("mcc7dbaccf493")}</p>
          <h1 className="bv-display gradient-text">{t("app.billing.title")}</h1>
          <p className="bv-caption mt-1">{t("app.billing.subtitle")}</p>
        </div>
      </div>

      {/* Error banner */}
      {errorMsg && (
        <div role="alert" className="flex items-center gap-3 px-4 py-3 rounded-xl mb-4 text-sm border border-error/20 bg-error/10 text-error">
          <span className="material-symbols-outlined text-base">error</span>
          <span className="flex-1">{errorMsg}</span>
          <button onClick={() => setErrorMsg(null)} className="bv-btn bv-btn-sm bv-btn-ghost">
            {t("app.billing.dismiss")}
          </button>
        </div>
      )}

      {loading ? (
        <div className="space-y-4">
          {[1, 2, 3].map((i) => (
            <div key={i} className="bv-glass rounded-2xl h-24 animate-shimmer" />
          ))}
        </div>
      ) : (
        <div className="bv-stagger">
          {stripeRefused && <p role="status" className="bv-caption mb-3" data-testid="billing-stripe-blocked">{t("app.billing.stripeBlocked")}</p>}

          {payment && <PaymentFailedNotice notice={payment} />}

          {/* ── Top 2-col grid: plan card + manage subscription ── */}
          <div className="grid grid-cols-1 lg:grid-cols-[1.3fr_1fr] gap-[18px] mb-[18px]">

            {/* Current plan card (+ the Subscribe-in-the-app box right under it when there is no subscription) */}
            <div className="flex flex-col gap-[18px]">
            <PlanSummaryCard
              view={planView}
              plan={plan}
              noSubscriptionLabel={t(payment ? "app.billing.noActivePlan" : "app.billing.noSubscription")}
              activeLabel={uiText("m3ed9a01e9231")}
              priceSuffix={uiText("m36319a66e749")}
              runsRemainingLabel={uiText("m52ef97127549")}
              renewalText={renewalText}
              unavailableText={unavailable ? t("app.billing.planUnavailable") : null}
              runsRemaining={limits.runs < 0 ? null : limits.runs - (usage?.live?.runs ?? 0)}
            />
            {showSubscribeBox && !payment && (
              <AppSubscribeBox copy={appSubscribeCopy(publicCopy, displayLocale, { signInHint: false })} />
            )}
            </div>

            {/* Manage subscription card */}
            <div className="bv-glass p-[22px] flex flex-col gap-2" data-testid="manage-subscription-card">
              <p className="bv-micro mb-2">{uiText("m3aacf07b35fc")}</p>
              <p className="bv-caption leading-relaxed mb-2">{uiText("m480aee3b6717")}</p>

              {/* Stripe (web) row: web checkout is not offered (BRA-006), so the row only
                  exists for an account that already has a Stripe customer record. */}
              {subscription?.stripeCustomerId && (
              <div
                className="flex items-center gap-3 py-[10px] border-b"
                style={{ borderColor: "var(--color-outline-variant)" }}
              >
                <div
                  className="w-[30px] h-[30px] rounded-[8px] flex items-center justify-center flex-shrink-0 border"
                  style={{ background: "var(--color-surface-container)", borderColor: "var(--bv-steel-highlight)" }}
                >
                  <span className="material-symbols-outlined text-sm text-on-surface-variant">credit_card</span>
                </div>
                <span className="bv-body text-on-surface flex-1">{uiText("mc55a17a9d9c0")}</span>
                <button onClick={handlePortal} disabled={portalLoading} className="bv-btn bv-btn-sm bv-btn-primary">{uiText("mcceb0b8f209d")}<span className="material-symbols-outlined bv-dir text-sm">arrow_forward</span>
                </button>
              </div>
              )}

              {/* App Store row */}
              <div
                className="flex items-center gap-3 py-[10px] border-b"
                style={{ borderColor: "var(--color-outline-variant)" }}
              >
                <div
                  className="w-[30px] h-[30px] rounded-[8px] flex items-center justify-center flex-shrink-0 border"
                  style={{ background: "var(--color-surface-container)", borderColor: "var(--bv-steel-highlight)" }}
                >
                  <span className="material-symbols-outlined text-sm text-on-surface-variant">smartphone</span>
                </div>
                <span className="bv-body text-on-surface flex-1">{uiText("m659adfa80ad7")}</span>
                <span className="bv-caption text-on-surface-variant">{uiText("mcd435f3d6d13")}</span>
              </div>

              {/* Google Play row */}
              <div className="flex items-center gap-3 py-[10px]">
                <div
                  className="w-[30px] h-[30px] rounded-[8px] flex items-center justify-center flex-shrink-0 border"
                  style={{ background: "var(--color-surface-container)", borderColor: "var(--bv-steel-highlight)" }}
                >
                  <span className="material-symbols-outlined text-sm text-on-surface-variant">play_arrow</span>
                </div>
                <span className="bv-body text-on-surface flex-1">{uiText("mf1b895df0335")}</span>
                <span className="bv-caption text-on-surface-variant">{uiText("mcd435f3d6d13")}</span>
              </div>
            </div>
          </div>

          <TeamSeatsPanel token={token} />

          {/* ── Usage meters ── */}
          <div className="bv-glass mb-[18px]">
            <div className="p-6 pb-0 flex items-center justify-between">
              <h2 className="bv-title uppercase tracking-wider">{uiText("m8546b709215e")}</h2>
            </div>
            <div className="p-6 flex flex-col gap-[18px]">
              {[
                { label: t("app.billing.meterRuns"), current: usage?.live?.runs ?? 0, limit: limits.runs, icon: "play_circle" },
                { label: runtimeCopy("m9f9acdbf39bc"), current: usage?.live?.workspaces ?? 0, limit: limits.companies, icon: "workspaces" },
                { label: t("app.billing.meterConnections"), current: usage?.live?.connections ?? 0, limit: limits.connectedAutomations, icon: "lan" },
                { label: t("app.billing.meterToolCalls"), current: usage?.live?.toolCalls ?? 0, limit: -1, icon: "build" },
              ].map((m) => {
                const unlimited = m.limit < 0;
                const pct = unlimited ? 38 : Math.min(100, (m.current / m.limit) * 100);
                const warn = !unlimited && pct >= 80;
                return (
                  <div key={m.label}>
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex items-center gap-2">
                        <span className="material-symbols-outlined text-base text-on-surface-variant">{m.icon}</span>
                        <span className="bv-body text-on-surface">{m.label}</span>
                      </div>
                      <span className="bv-mono text-on-surface-variant">
                        {unlimited
                          ? (planView.kind === "named" ? runtimeCopy("m3800b6e67ce8", { value0: planName }) : t("app.billing.unlimited"))
                          : `${m.current} / ${m.limit}`}
                      </span>
                    </div>
                    <UsageBar pct={pct} warn={warn} />
                  </div>
                );
              })}
            </div>
          </div>

          {/* ── Invoices table ── */}
          {usage?.meters && usage.meters.length > 0 && (
            <>
              <h2 className="bv-title uppercase tracking-wider mb-4">{t("app.billing.usageHistory")}</h2>
              <div className="bv-glass overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm border-collapse">
                    <thead>
                      <tr style={{ borderBottom: "1px solid var(--color-outline-variant)" }}>
                        <th className="text-left px-[18px] py-[13px] bv-micro text-on-surface-variant font-medium">{t("app.billing.thMetric")}</th>
                        <th className="text-right px-[18px] py-[13px] bv-micro text-on-surface-variant font-medium">{t("app.billing.thValue")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {usage.meters.map((m: any, i: number) => (
                        <tr
                          key={i}
                          className="interactive-row"
                          style={{ borderBottom: "1px solid rgba(35,40,51,0.6)" }}
                        >
                          <td className="px-[18px] py-[13px] bv-body text-on-surface-variant">{m.metric}</td>
                          <td className="px-[18px] py-[13px] text-right bv-mono text-on-surface">{m.value}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
