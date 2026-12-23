import { redirect } from "next/navigation";
import { approvalsRedirectsToInbox, uxInboxEnabled } from "../../lib/ux-inbox/flag";
import ApprovalCenter from "../../components/approvals/ApprovalCenter";
import ApprovalsLegacy from "../../components/approvals/ApprovalsLegacy";
import { OrderedReviewsNotice } from "../../components/ordered-reviews/OrderedReviews";
import { orderedReviewsEnabled } from "../../lib/ordered-reviews/flag";
import { showApprovalCenter, uxApprovalsEnabled } from "../../lib/ux-approvals/flag";

/**
 * BRA-UX-05i — Onay ve güvenlik merkezi. Bayrak (`NEXT_PUBLIC_UX_APPROVALS`) KAPALIYKEN eski onay sayfası (`ApprovalsLegacy`) birebir
 * sunulur; açıkken sheet'li yeni ekran (ADR-0004). `?view=classic` bayrak açıkken de eski sayfayı verir. Bayrak istek anında okunur
 * (`force-dynamic`), derleme anında gömülmez.
 */
export const dynamic = "force-dynamic";

export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<{ view?: string | string[] }> }) {
  const { view } = await searchParams;
  // BRA-240: `NEXT_PUBLIC_UX_INBOX` açıkken onaylar tek gelen kutusunun onay sekmesindedir; kapalıyken aşağısı birebir eski hâl.
  if (approvalsRedirectsToInbox(uxInboxEnabled(), view)) redirect("/inbox?bucket=needs_approval");
  const page = showApprovalCenter(uxApprovalsEnabled(), view) ? <ApprovalCenter /> : <ApprovalsLegacy />;
  return orderedReviewsEnabled() ? <><OrderedReviewsNotice />{page}</> : page;
}
