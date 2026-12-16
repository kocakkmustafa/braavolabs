import { z } from "zod";
import { decryptForTenant, encryptForTenant } from "../../lib/encryption";
import { AppError } from "../../middleware/error";

const paths = z.enum([
  "companyMemberships", "approvalDecisions", "ownedRuns", "devices", "activity", "subscription.storeSubscriptions",
]);
const position = z.object({ id: z.string().min(1), createdAt: z.string().datetime() });
const continuation = z.object({
  page: z.number().int().safe().min(2),
  expiresAt: z.number().int(),
  positions: z.partialRecord(paths, position),
});

type Path = z.infer<typeof paths>;
type Positions = Partial<Record<Path, z.infer<typeof position>>>;
const ttlMs = 60 * 60 * 1000;
export const MAX_EXPORT_CURSOR_LENGTH = 8192;

function readCursor(cursor: string, tenantId: string, aad: string) {
  try {
    // Accept only the authenticated tenant format, never the legacy decryption fallback.
    const encoded = cursor.slice(3);
    if (!cursor.startsWith("v4:") || cursor.length > MAX_EXPORT_CURSOR_LENGTH ||
        Buffer.from(encoded, "base64").toString("base64") !== encoded) throw new Error();
    const state = continuation.parse(JSON.parse(decryptForTenant(cursor, tenantId, aad)));
    if (Date.now() >= state.expiresAt || !Object.keys(state.positions).length) throw new Error();
    return state;
  } catch {
    throw new AppError(400, "Invalid or expired export cursor");
  }
}

/** Only overflowing lists travel to the next page. Each boundary is the last row returned. */
export function exportWindow(userId: string, tenantId: string, cap: number, options?: { paged: true; cursor?: string }) {
  const aad = JSON.stringify(["personal-export-v1", tenantId, userId]);
  const current = options?.cursor === undefined ? null : readCursor(options.cursor, tenantId, aad);
  const next: Positions = {};
  const truncatedLists: Path[] = [];

  function includes(path: Path) {
    return !current || !!current.positions[path];
  }

  // A strict tuple comparison also works if the previous boundary row was deleted.
  function after(path: Path) {
    const last = current?.positions[path];
    if (!last) return {};
    const createdAt = new Date(last.createdAt);
    return path === "companyMemberships"
      ? { OR: [{ createdAt: { gt: createdAt } }, { createdAt, id: { gt: last.id } }] }
      : { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: last.id } }] };
  }

  function bounded<T extends { id: string; createdAt: Date }>(path: Path, rows: T[]): T[] {
    if (rows.length <= cap) return rows;
    truncatedLists.push(path);
    if (options) {
      const last = rows[cap - 1];
      next[path] = { id: last.id, createdAt: last.createdAt.toISOString() };
    }
    return rows.slice(0, cap);
  }

  function limits() {
    const base = { perList: cap, truncatedLists };
    if (!options) return base;
    const page = current?.page ?? 1;
    const nextCursor = truncatedLists.length ? encryptForTenant(
      JSON.stringify({ page: page + 1, expiresAt: Date.now() + ttlMs, positions: next }), tenantId, aad,
    ) : null;
    if (nextCursor && nextCursor.length > MAX_EXPORT_CURSOR_LENGTH) throw new AppError(500, "Export boundary too large");
    return { ...base, page, nextCursor };
  }

  return { after, includes, bounded, limits };
}
