import { z } from "zod";
import { decryptForTenant, encryptForTenant } from "../../lib/encryption";
import { AppError } from "../../middleware/error";

const paths = z.enum([
  "companyMemberships", "approvalDecisions", "ownedRuns", "devices", "activity", "subscription.storeSubscriptions",
  "chatMessages", "runInstructions",
]);
const position = z.object({ id: z.string().min(1), createdAt: z.string().datetime() });
const continuation = z.object({
  page: z.number().int().safe().min(2),
  expiresAt: z.number().int(),
  positions: z.partialRecord(paths, position),
});

type Path = z.infer<typeof paths>;
type Positions = Partial<Record<Path, z.infer<typeof position>>>;
export const ttlMs = 60 * 60 * 1000;
/** Off unless FULL_DATA_EXPORT is "true": the wider personal file here and the file of a company (export/company-data.ts). */
export const fullDataExportEnabled = (): boolean => process.env.FULL_DATA_EXPORT === "true";
export const MAX_EXPORT_CURSOR_LENGTH = 8192;

/** Opens a sealed continuation for the account and purpose in `aad`, and nothing else. Also used by export/company-data.ts. */
export function openExportCursor<T extends { expiresAt: number }>(cursor: string, tenantId: string, aad: string, schema: z.ZodType<T>): T {
  try {
    // Accept only the authenticated tenant format, never the legacy decryption fallback.
    const encoded = cursor.slice(3);
    if (!cursor.startsWith("v4:") || cursor.length > MAX_EXPORT_CURSOR_LENGTH ||
        Buffer.from(encoded, "base64").toString("base64") !== encoded) throw new Error();
    const state = schema.parse(JSON.parse(decryptForTenant(cursor, tenantId, aad)));
    if (Date.now() >= state.expiresAt) throw new Error();
    return state;
  } catch {
    throw new AppError(400, "Invalid or expired export cursor");
  }
}

function readCursor(cursor: string, tenantId: string, aad: string) {
  const state = openExportCursor(cursor, tenantId, aad, continuation);
  if (!Object.keys(state.positions).length) throw new AppError(400, "Invalid or expired export cursor");
  return state;
}

/** Only overflowing lists travel to the next page. Each boundary is the last row returned. */
export function exportWindow(userId: string, tenantId: string, cap: number, options?: { paged: true; cursor?: string; chats?: boolean }) {
  const aad = JSON.stringify(["personal-export-v1", tenantId, userId]);
  const current = options?.cursor === undefined ? null : readCursor(options.cursor, tenantId, aad);
  const next: Positions = {};
  const truncatedLists: Path[] = [];

  /** EKP-10: the two chat lists come only to a client that asked for them, and while the switch is on. */
  function chats(path: "chatMessages" | "runInstructions") {
    const wanted = current ? !!current.positions[path] : options?.chats === true;
    if (wanted && !fullDataExportEnabled()) {
      // A part cannot be left out in silence: the client starts again and gets the shorter file from the beginning.
      if (current) throw new AppError(400, "Invalid or expired export cursor");
      return false;
    }
    return wanted;
  }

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

  return { after, includes, chats, bounded, limits };
}
