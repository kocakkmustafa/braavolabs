/** The email sequences of a company that stand still: what `GET /outreach/paused` says, and the press that starts one again. */
import { apiFetch } from "../../lib/api";
import { captureAuthSession, isAuthSessionCurrent } from "../../lib/store";

export const PAUSE_REASONS = [
  "job_lost", "delivery_uncertain", "consent_not_recorded", "contact_without_email", "address_changed", "company_not_active",
  "steps_unreadable", "account_closed",
] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

export interface PausedItem {
  id: string;
  sequence: string;
  name: string | null;
  email: string | null;
  step: number | null;
  /** Null: none was recorded, or one this page does not know. */
  reason: PauseReason | null;
  pausedAt: string | null;
  resumable: boolean;
}
export interface PausedView {
  canResume: boolean;
  items: PausedItem[];
  /** How many pages `items` holds; a new reading brings as many. */
  pages: number;
  next: string | null;
}
export interface PausedPort {
  page(after: string | null, signal?: AbortSignal): Promise<unknown>;
  resume(id: string): Promise<unknown>;
}

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

/** Null: the server has no such list, or sequences are switched off there. A list that cannot be read throws. */
export function parsePage(raw: unknown): Omit<PausedView, "pages"> | null {
  if (!record(raw) || raw.available !== true) return null;
  if (!Array.isArray(raw.enrollments)) throw new Error("Unreadable list of paused sequences");
  const items = raw.enrollments.map((e): PausedItem => {
    if (!record(e) || !text(e.id) || typeof e.sequence !== "string" || !record(e.contact)) throw new Error("Unreadable paused sequence");
    return {
      id: e.id as string, sequence: e.sequence, name: text(e.contact.name), email: text(e.contact.email),
      step: typeof e.step === "number" && Number.isSafeInteger(e.step) && e.step > 0 ? e.step : null,
      reason: PAUSE_REASONS.find((r) => r === e.reason) ?? null,
      pausedAt: typeof e.pausedAt === "string" && Number.isFinite(Date.parse(e.pausedAt)) ? e.pausedAt : null,
      resumable: e.resumable === true,
    };
  });
  return { canResume: raw.canResume === true, items, next: text(raw.next) };
}

/** The first `pages` pages, each enrollment once. */
export async function readPaused(port: PausedPort, pages = 1, signal?: AbortSignal): Promise<PausedView | null> {
  let view: PausedView | null = null;
  while (view === null || (view.pages < pages && view.next !== null)) {
    const page = parsePage(await port.page(view?.next ?? null, signal));
    if (page === null) return null;
    view = append(view, page);
  }
  return view;
}

/** One page more behind what is shown. */
export async function readMore(port: PausedPort, view: PausedView): Promise<PausedView | null> {
  const page = parsePage(await port.page(view.next));
  return page && append(view, page);
}

function append(view: PausedView | null, page: Omit<PausedView, "pages">): PausedView {
  if (!view) return { ...page, pages: 1 };
  const shown = new Set(view.items.map((i) => i.id));
  return { ...page, items: [...view.items, ...page.items.filter((i) => !shown.has(i.id))], pages: view.pages + 1 };
}

export const without = (view: PausedView, id: string): PausedView => ({ ...view, items: view.items.filter((i) => i.id !== id) });

/**
 * `view` was read anew and no longer holds the enrollment, and it reaches that far back. Newer ones in front can push it
 * behind the last page read: then nothing is known about it.
 */
export const gone = (view: PausedView, id: string): boolean =>
  (view.next === null || view.next <= id) && !view.items.some((i) => i.id === id);

/** One sign-in: what was asked under it is never answered under another. */
export function pausedConnection(companyId: string): PausedPort {
  const session = captureAuthSession();
  const request = (path: string, init: { method?: "POST"; signal?: AbortSignal } = {}) =>
    isAuthSessionCurrent(session)
      ? apiFetch<unknown>(path, { token: captureAuthSession().token ?? "", cache: "no-store", ...init })
      : Promise.reject(new Error("Signed in anew"));
  return {
    page: (after, signal) =>
      request(`/outreach/paused?companyId=${encodeURIComponent(companyId)}${after === null ? "" : `&after=${encodeURIComponent(after)}`}`, { signal }),
    resume: (id) => request(`/outreach/enrollments/${encodeURIComponent(id)}/resume`, { method: "POST" }),
  };
}
