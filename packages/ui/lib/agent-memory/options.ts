/** What the server says a person may do with the memory of a company. No answer, an older server or a strange answer: nothing. */
import { RUN_ORIGINS, type Ask, type RunOrigin } from "./capture";
import { isType } from "./shape";

export type MemoryOptions = Readonly<{ read: boolean; review: boolean; edit: boolean; capture: boolean; recovery: boolean; /** An owner may say which agent roles read an entry. */ roles: boolean; asks: readonly Ask[] }>;
export const NO_OPTIONS: MemoryOptions = { read: false, review: false, edit: false, capture: false, recovery: false, roles: false, asks: [] };

export function parseOptions(raw: unknown, companyId: string): MemoryOptions {
  const from = (raw ?? {}) as Record<string, unknown>;
  if (from.version !== "memory-options.v1" || from.companyId !== companyId || !Array.isArray(from.asks)) return NO_OPTIONS;
  const yes = (key: string) => from[key] === true;
  // A question this page has no words for is not asked.
  const asks = from.asks.filter((ask: Partial<Ask> | null): ask is Ask => RUN_ORIGINS.includes(ask?.origin as RunOrigin) && isType(ask?.type))
    .map(({ origin, type }) => ({ origin, type }));
  return { read: yes("read"), review: yes("review"), edit: yes("edit"), capture: yes("capture"), recovery: yes("recovery"), roles: yes("roles"), asks };
}

/** A refusal will be the same the next time. Silence and a fault of the server say nothing. */
export function noQuestion(error: unknown): readonly Ask[] | null {
  const status = Number((error as { status?: unknown } | null)?.status);
  return status >= 400 && status < 500 && status !== 408 && status !== 429 ? [] : null;
}
