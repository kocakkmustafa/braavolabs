"use client";

import { useTranslations } from "next-intl";
import { SOURCE_NAME, type PaymentNotice } from "../../lib/subscription-line";

/** N074a: the last payment failed; where the plan was bought, and that it comes back with the payment. Never a price or a sale. */
export default function PaymentFailedNotice({ notice }: { notice: PaymentNotice }) {
  const t = useTranslations("app.billing");
  return (
    <div role="status" className="px-4 py-3 rounded-xl mb-[18px] text-sm text-on-surface" style={{ border: "1px solid var(--bv-status-running)" }} data-testid="billing-payment-failed">
      <p>{t("paymentFailed")}{notice.source && ` ${t("paymentBoughtAt", { source: SOURCE_NAME[notice.source] })}`}</p>
      {notice.planOff && <p className="mt-1">{t("paymentReturns")}</p>}
    </div>
  );
}
