export type ExportProgress =
  | { status: "more"; page: number; cursor: string; stamp: string }
  | { status: "complete" | "partial" | "restart" };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keep only the continuation in memory. Never serialize it into a downloaded part. */
export function prepareExportPart(
  data: unknown,
  userId: string,
  tenantId: string,
  previous: ExportProgress | null,
) {
  if (!userId || !record(data) || !record(data.profile) || data.profile.id !== userId ||
      !record(data.tenant) || data.tenant.id !== tenantId) {
    throw new Error("Unexpected export owner");
  }
  const lists = ["companyMemberships", "approvalDecisions", "ownedRuns", "devices", "activity"];
  // EKP-10: only in the parts of an export that has them, and only while the server offers them.
  const optional = ["chatMessages", "runInstructions"];
  const bounded = (rows: unknown) => Array.isArray(rows) && rows.length <= 1000;
  if (typeof data.exportedAt !== "string" || !("notificationPreferences" in data) || !("skillPublisher" in data) ||
      !lists.every(key => bounded(data[key])) || !optional.every(key => !(key in data) || bounded(data[key])) || !record(data.subscription) || !bounded(data.subscription.storeSubscriptions)) {
    throw new Error("Incomplete export");
  }
  const prior = previous?.status === "more" ? previous : null;
  const page = prior ? prior.page + 1 : 1;
  const stamp = prior?.stamp ?? new Date().toISOString().replace(/:/g, "-");
  const filename = `braavolabs-data-export-${stamp}-part-${page}.json`;
  const { exportLimits, ...payload } = data;
  // Servers before list limits had no metadata and cannot confirm completeness.
  if (exportLimits === undefined && !prior) return { filename, payload, progress: null };
  if (!record(exportLimits) || exportLimits.perList !== 1000 || !Array.isArray(exportLimits.truncatedLists) ||
      !exportLimits.truncatedLists.every(key => lists.includes(key) || (optional.includes(key) && key in data) || key === "subscription.storeSubscriptions")) {
    throw new Error("Invalid export limits");
  }

  const { nextCursor, ...limits } = exportLimits;
  const more = exportLimits.truncatedLists.length > 0;
  const legacy = !prior && limits.page === undefined && nextCursor === undefined;
  const validCursor = more
    ? typeof nextCursor === "string" && nextCursor.length <= 8192 && nextCursor.trim().length > 0 && nextCursor !== prior?.cursor
    : nextCursor === null;
  if (!legacy && (limits.page !== page || !validCursor)) {
    throw new Error("Inconsistent export page");
  }
  const progress: ExportProgress = typeof nextCursor === "string"
    ? { status: "more", page, cursor: nextCursor, stamp }
    : { status: more ? "partial" : "complete" };
  return { filename, payload: { ...payload, exportLimits: limits }, progress };
}
