import InboxLegacy from "../../components/inbox/InboxLegacy";
import JobsInbox from "../../components/inbox/JobsInbox";
import { OrderedReviewsNotice } from "../../components/ordered-reviews/OrderedReviews";
import { orderedReviewsEnabled } from "../../lib/ordered-reviews/flag";
import { uxCodeEnabled } from "../../lib/ux-code/flag";
import { uxJobsEnabled } from "../../lib/ux-jobs/flag";
import { uxInboxEnabled } from "../../lib/ux-inbox/flag";

/**
 * BRA-UX-05c — İşler. Bayrak (`NEXT_PUBLIC_UX_JOBS`) KAPALIYKEN eski gelen kutusu (`InboxLegacy`) birebir sunulur;
 * açıkken 4 kovalı İşler omurgası (ADR-0004). Bayrak istek anında okunur (`dynamic`), derleme anında gömülmez.
 */
export const dynamic = "force-dynamic";

export default function InboxPage() {
  // BRA-240: `NEXT_PUBLIC_UX_INBOX` (varsayılan KAPALI) İşler ekranını "Waiting on you" şeridiyle sunar; kapalıyken aşağıdaki
  // iki satır bu bilet ÖNCEKİ davranışın aynısıdır.
  const page = uxInboxEnabled() ? <JobsInbox codeChange={uxCodeEnabled()} waitingStrip />
    : uxJobsEnabled() ? <JobsInbox codeChange={uxCodeEnabled()} /> : <InboxLegacy />;
  return orderedReviewsEnabled() ? <><OrderedReviewsNotice />{page}</> : page;
}
