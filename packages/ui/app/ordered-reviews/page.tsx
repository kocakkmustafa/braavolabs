import { notFound } from "next/navigation";
import { OrderedReviewList } from "../../components/ordered-reviews/OrderedReviews";
import { orderedReviewsEnabled } from "../../lib/ordered-reviews/flag";

export const dynamic = "force-dynamic";

export default function OrderedReviewsRoute() {
  if (!orderedReviewsEnabled()) notFound();
  return <OrderedReviewList />;
}
