import JobWorkspace from "../../../components/job/JobWorkspace";
import RunDetailLegacy from "../../../components/runs/RunDetailLegacy";
import RunChat from "../../../components/chats/RunChat";
import { OrderedReviewsNotice } from "../../../components/ordered-reviews/OrderedReviews";
import { orderedReviewsEnabled } from "../../../lib/ordered-reviews/flag";
import { sharedChatsEnabled } from "../../../lib/shared-chats/flag";
import { uxCodeEnabled } from "../../../lib/ux-code/flag";
import { showWorkspace, uxWorkspaceEnabled } from "../../../lib/ux-workspace/flag";

/**
 * BRA-UX-05b — iş sayfası. Bayrak (`NEXT_PUBLIC_UX_WORKSPACE`) KAPALIYKEN eski ayrıntı sayfası (`RunDetailLegacy`) birebir sunulur;
 * açıkken birleşik çalışma alanı (kip morfu Özet/Çıktı/Kaput, ADR-0004). `?view=classic` bayrak açıkken de eski sayfayı verir
 * (yeniden çalıştırma, geri alma, ısı haritası orada). Bayrak istek anında okunur (`force-dynamic`), derleme anında gömülmez.
 * BRA-UX-05e: `NEXT_PUBLIC_UX_CODE` Çıktı sekmesindeki kod değişikliği kartını açar (varsayılan KAPALI; sunucuda okunup `codeChange` olarak iletilir).
 */
export const dynamic = "force-dynamic";

export default async function RunPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ view?: string | string[] }> }) {
  const { view } = await searchParams;
  const page = showWorkspace(uxWorkspaceEnabled(), view) ? <JobWorkspace codeChange={uxCodeEnabled()} /> : <RunDetailLegacy />;
  const reviews = orderedReviewsEnabled(), chat = sharedChatsEnabled();
  if (!reviews && !chat) return page;
  const { id } = await params;
  return <>{reviews && <OrderedReviewsNotice runId={id} />}{page}{chat && <RunChat runId={id} />}</>;
}
