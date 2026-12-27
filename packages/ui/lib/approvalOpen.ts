/**
 * OTO-02: an approval waits until a person decides. A yes first opens the card (`POST /approvals/:id/open`): the server says
 * whether it still reads as on the screen and gives a short window for exactly this yes. If anything differs, nothing is sent,
 * the card is shown as it is now, and the person taps again. A no and an answer to a question never come through here.
 * The phone carries the same rules (mobile `lib/approvalOpen.ts`).
 */
export interface OpenableCard {
  id: string;
  type?: string | null;
  createdAt?: string;
  expiresAt?: string | null;
  /** Waits until a person decides. Absent on every other card and from an older server. */
  openEnded?: boolean;
  /** The value of the card as the server showed it; goes back unchanged. */
  shown?: string;
  /** A site question that waits: where it is asked, and whether this person is asked. It is allowed there only, never from a card. */
  siteQuestion?: { surface?: string; mine?: boolean };
  /** Ours, set here: why only a no is possible. Gone as soon as the list is read again. */
  onlyNo?: string;
}
export interface OpenedApproval { card: Record<string, unknown> & { id: string }; shown: string | null; changed: boolean; window: string | null; blocked: string | null }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function parseOpened(raw: unknown, id: string): OpenedApproval {
  if (!isObj(raw) || !isObj(raw.card) || raw.card.id !== id || typeof raw.changed !== "boolean") throw new Error("Invalid approval card.");
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  return { card: raw.card as OpenedApproval["card"], shown: text(raw.shown), changed: raw.changed, window: text(raw.window), blocked: text(raw.blocked) };
}

/** What it asked about is gone: the server closes the card, at once or a little later. */
const CLOSED = ["run_over", "workspace_gone", "connection_gone", "step_gone", "takeover_gone"];
const STAYS = ["plan_changed", "connection_changed", "asks_off", "not_yours", "other_device", "permission_over"];
const WORDS = "app.approvals.waiting.";

/** Cards of which that was said. It never comes back, so until the server took the card away it stays with only a no. */
const over = new Map<string, string>();
/** Why this card can only be refused, or null. */
export const onlyNoOf = (card: { id?: unknown; onlyNo?: string; siteQuestion?: { mine?: boolean } }): string | null =>
  card.onlyNo ?? over.get(card.id as string) ?? (card.siteQuestion ? (card.siteQuestion.mine ? "other_device" : "not_yours") : null);

/** Why only a no is possible now. A value this version does not know has the general sentence. */
export const blockedKey = (value: string): string => WORDS + (CLOSED.includes(value) || STAYS.includes(value) ? value : "onlyNo");
/** Why a card was closed by the server; null for a card that a person decided. */
export function goneKey(card: { gone?: unknown }): string | null {
  if (typeof card.gone !== "string" || !card.gone) return null;
  return WORDS + (CLOSED.includes(card.gone) || card.gone === "program_deadline" ? card.gone : "goneOther");
}

/** What a waiting card says about time: since when, and only for an outside program the end it set itself. Null: as before. */
export function waitingTimes(card: OpenableCard): { since: string | null; programUntil: string | null } | null {
  if (card.openEnded !== true) return null;
  return { since: card.createdAt ?? null, programUntil: card.type === "OUTSIDE_ASK" ? card.expiresAt ?? null : null };
}

const statusOf = (err: unknown) => (isObj(err) || err instanceof Error ? err as { status?: unknown; code?: unknown } : {});
const BUDGET = new Map([["RUN_BUDGET_NO_ROOM", "noRoom"], ["RUN_BUDGET_UNREADABLE", "unreadable"]]);
/** The run cannot go on for its budget: nothing was sent and it still waits. The sentence for that, or null for every other answer. */
export function budgetKey(err: unknown): string | null {
  const { status, code } = statusOf(err), word = status === 409 && BUDGET.get(code as string);
  return word ? WORDS + word : null;
}
const REOPEN = ["APPROVAL_CHANGED", "APPROVAL_WINDOW_OVER", "APPROVAL_OPEN_AGAIN"];

/** Everything of a card a person reads or signs. For a card that came without `shown`: the server cannot compare it then. */
const READ = ["type", "description", "descriptionCut", "amountUsd", "metadata", "details", "artifact", "additionalText", "outsideAsk", "controlReview"];
const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable)
  : isObj(v) ? Object.fromEntries(Object.keys(v).filter((k) => v[k] !== undefined && v[k] !== null).sort().map((k) => [k, stable(v[k])])) : v;
const reading = (card: object) => JSON.stringify(stable(Object.fromEntries(READ.map((k) => [k, (card as Record<string, unknown>)[k]]))));

export type YesOutcome<C, R> =
  | { kind: "sent"; result: R }
  /** Nothing was sent. `card` takes the place of the one on the screen; `closed`: nobody has to decide it any more, the list is read again. */
  | { kind: "look"; card: C; say: string; closed: boolean };

/** Sends a yes for the card on the screen, or says why it was not sent. Throws what the server or the connection said otherwise. */
export async function sendYes<C extends OpenableCard, R>(
  card: C, open: (id: string, shown?: string) => Promise<OpenedApproval>, send: (card: C, window?: string) => Promise<R>,
): Promise<YesOutcome<C, R>> {
  const look = (next: C, key: string, closed = false): YesOutcome<C, R> => ({ kind: "look", card: next, say: key, closed });
  /** The card as it is now, with a window only when it reads the same as the one on the screen. Null: the server has no such way. */
  const opened = async (): Promise<{ next: C; window: string } | { stop: YesOutcome<C, R> } | null> => {
    let got: OpenedApproval;
    try { got = await open(card.id, card.shown); } catch (err) {
      if (statusOf(err).status === 404) return null;
      throw err;
    }
    const next = { ...got.card, ...(got.shown ? { shown: got.shown } : {}) } as unknown as C;
    if (got.blocked && CLOSED.includes(got.blocked)) over.set(card.id, got.blocked);
    if (got.blocked) return { stop: look({ ...next, onlyNo: got.blocked }, blockedKey(got.blocked), CLOSED.includes(got.blocked)) };
    if (got.changed || (!card.shown && reading(card) !== reading(next))) return { stop: look(next, WORDS + "changed") };
    return got.window ? { next, window: got.window } : { stop: look(next, WORDS + "openAgain") };
  };

  const first = await opened();
  if (first && "stop" in first) return first.stop;
  try {
    // An older server, or a card of another kind: the way it always was.
    return { kind: "sent", result: first ? await send(first.next, first.window) : await send(card) };
  } catch (err) {
    const { status, code } = statusOf(err);
    if (status !== 409) throw err;
    // Still open, but the company's work is stopped or the program is gone. An older server says it too, there without an opening.
    if (!code && /can only be refused\.?$/.test(String((err as { message?: unknown }).message ?? ""))) return look({ ...(first ? first.next : card), onlyNo: "onlyNo" }, WORDS + "onlyNo");
    const budget = budgetKey(err);
    if (budget) return look(first ? first.next : card, budget);
    if (!REOPEN.includes(code as string)) throw err;
    // Still open, nothing sent. Read it again; the next yes comes from a tap, never from here.
    const again = await opened().catch((e: unknown) => {
      const s = statusOf(e).status;
      if (s === 409 || s === 403) throw e;
      return null; // no connection: the card stays, and the next tap opens it
    });
    if (again && "stop" in again) return again.stop;
    return look(again ? again.next : card, WORDS + (code === "APPROVAL_CHANGED" ? "changed" : "openAgain"));
  }
}

/** How long after the tap a yes may still leave. */
const TAP_MS = 60_000;
/**
 * The sign-in of one tap. Each request takes the token of its own moment, because the first one may have renewed it. Opening the
 * card can take long: when the person left the page or the tap is old, the yes is not sent (it reads as "open it again").
 */
export function oneTap(session: () => string | null, here: () => boolean): { token: () => string; yes: () => string } {
  const at = Date.now();
  const token = () => {
    const now = here() ? session() : null;
    if (!now) throw new Error("This page or sign-in is over.");
    return now;
  };
  return { token, yes: () => {
    if (Date.now() - at > TAP_MS) throw Object.assign(new Error("The tap is old."), { status: 409, code: "APPROVAL_OPEN_AGAIN" });
    return token();
  } };
}

/** One decision on a card. Only a yes to an action is opened first; a no and an answer are always taken as they are. */
export async function decideCard<C extends OpenableCard, R>(
  card: C, decision: "APPROVED" | "REJECTED", open: (id: string, shown?: string) => Promise<OpenedApproval>, send: (card: C, window?: string) => Promise<R>,
): Promise<YesOutcome<C, R>> {
  if (decision === "APPROVED" && card.type !== "INPUT") return sendYes(card, open, send);
  try { return { kind: "sent", result: await send(card) }; } catch (err) {
    // An answer lets the run go on, so it can meet the budget too: still open, nothing was sent.
    const budget = budgetKey(err);
    if (budget) return { kind: "look", card, say: budget, closed: false };
    throw err;
  }
}

/** The times of a waiting card as sentences; null for every other card (the caller keeps what it always showed). */
export function waitingLines(card: OpenableCard, when: (iso: string) => string | null, t: (key: string, values: { value: string }) => string): string[] | null {
  const times = waitingTimes(card);
  if (!times) return null;
  const line = (key: string, iso: string | null) => { const value = iso && when(iso); return value ? [t(WORDS + key, { value })] : []; };
  return [...line("since", times.since), ...line("programUntil", times.programUntil)];
}
