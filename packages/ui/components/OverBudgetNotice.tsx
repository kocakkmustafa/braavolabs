/** The notice over a forecast above the budget. That the budget stops nothing is said only when the server says so. */
export function OverBudgetNotice({ limitsStopCalls, t }: { limitsStopCalls?: boolean; t: (key: string) => string }) {
  return (
    <div
      role="alert"
      style={{
        marginTop: 8,
        padding: "8px 10px",
        background: "rgba(248,113,113,0.10)",
        border: "1px solid rgba(248,113,113,0.25)",
        borderRadius: 8,
        fontSize: 11,
        color: "var(--color-error)",
      }}
    >
      {t(limitsStopCalls === false ? "over_budget_warning" : "over_budget_limits_on")}
    </div>
  );
}
