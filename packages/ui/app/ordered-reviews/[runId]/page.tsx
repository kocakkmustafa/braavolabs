import { notFound } from "next/navigation";
import { OrderedReviewPage } from "../../../components/ordered-reviews/OrderedReviews";
import { orderedReviewsEnabled } from "../../../lib/ordered-reviews/flag";

export const dynamic = "force-dynamic";

export default async function OrderedReviewRoute({ params }: { params: Promise<{ runId: string }> }) {
  if (!orderedReviewsEnabled()) notFound();
  return <OrderedReviewPage runId={(await params).runId} />;
}
