/**
 * EKP-08 w: the ordered-review pages. Same switch as the API (`ORDERED_REVIEW_GATE`, only the literal `true`), OFF by default;
 * the web server needs the same value. OFF: the pages answer 404, no other page changes and nothing is requested. Read on the
 * server per request.
 */
export const orderedReviewsEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.ORDERED_REVIEW_GATE === "true";
