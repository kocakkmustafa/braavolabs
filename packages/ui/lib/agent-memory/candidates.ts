/** What agents and people have written down waits here, one entry at a time, until somebody says yes or no to its exact text. */
import { checkDecision, parseReview, type Decision, type Proof, type Review } from "./review";
import { exact, failureOf, isId, type Entry, type Failure } from "./shape";

export type CandidatePort = Readonly<{
  page(cursor: string | null, signal: AbortSignal): Promise<unknown>;
  preview(id: string, signal: AbortSignal): Promise<unknown>;
  decide(id: string, proof: Proof, decision: Decision, signal: AbortSignal): Promise<unknown>;
}>;
export type CandidateOutcome = { done: Decision } | { failure: Failure };
export type CandidateView = { outcome?: CandidateOutcome } & (
  | { state: "loading" | "error" }
  | { state: "empty"; /** Entries put off are still there. */ later: boolean }
  | { state: "review"; item: Entry; choose(decision: Decision): void; skip(): void }
  | { state: "confirm"; item: Entry; decision: Decision; confirm(): void; cancel(): void });

export function candidatePage(raw: unknown, cursor: string | null): { ids: string[]; nextCursor: string | null } {
  const bad = () => new Error("Unexpected list of waiting entries");
  if (!exact(raw, ["version", "items", "nextCursor"]) || raw.version !== "memory-candidates.v1" || !Array.isArray(raw.items) || raw.items.length > 50) throw bad();
  let last = cursor ?? "";
  const ids = raw.items.map((row: unknown) => {
    if (!exact(row, ["id"]) || !isId(row.id) || row.id <= last) throw bad();
    return last = row.id;
  });
  if (raw.nextCursor !== null && (ids.length !== 50 || raw.nextCursor !== last)) throw bad();
  return { ids, nextCursor: raw.nextCursor };
}

/** As in the editor: a state is good for one press, nothing is sent twice, and an answer that comes too late changes nothing. */
export function candidateReview({ companyId, port, valid, publish }: {
  companyId: string; port: CandidatePort; valid: () => boolean; publish: (view: CandidateView) => void;
}) {
  const controller = new AbortController();
  const { signal } = controller;
  let view: CandidateView = { state: "loading" };
  let queue: string[] = [];
  let cursor: string | null = null;
  let more = true;
  /** Nothing was written or decided since the list was last begun from its start. */
  let fresh = false;
  /** What the work that runs now will say at its end; an error says it too. */
  let told: CandidateOutcome | undefined;
  /** The work that runs now; an older one shows nothing any more. */
  let turn: object | undefined;
  const decided = new Set<string>();
  const later = new Set<string>();
  const show = (next: CandidateView) => { view = next; publish(next); };
  const usable = (from: CandidateView) => !signal.aborted && from === view && valid();

  async function run(from: CandidateView | null, work: (going: () => boolean) => Promise<void>) {
    if (signal.aborted || !valid() || (from && from !== view)) return;
    const mine = turn = {};
    fresh = false;
    told = undefined;
    show({ state: "loading" });
    const going = () => !signal.aborted && mine === turn && valid();
    try { await work(going); } catch { if (going()) show({ state: "error", ...(told ? { outcome: told } : {}) }); }
  }
  /** The first entry is over here; who still shows it is told at once. */
  const pass = (to: Set<string>) => { to.add(queue.shift()!); if (view.state === "loading" && usable(view)) show({ state: "loading" }); };
  /** The next entry that still waits; one that somebody else has decided meanwhile is passed over. */
  async function next(going: () => boolean, outcome?: CandidateOutcome) {
    told = outcome;
    for (;;) {
      const id = queue[0];
      if (id === undefined) {
        if (!more && fresh) { if (going()) show({ state: "empty", later: later.size > 0, ...(outcome ? { outcome } : {}) }); return; }
        // After the last page the cursor is null again: the list is read once more from its start, for a new entry can stand anywhere in it.
        if (cursor === null) fresh = true;
        const page = candidatePage(await port.page(cursor, signal), cursor);
        if (!going()) return;
        queue = page.ids.filter(one => !decided.has(one) && !later.has(one));
        cursor = page.nextCursor;
        more = cursor !== null;
        continue;
      }
      const sent = performance.now();
      let review: Review;
      try {
        review = parseReview(await port.preview(id, signal), { id, companyId });
      } catch (error) {
        if (!going()) return;
        if ((error as { status?: unknown } | null)?.status !== 404) throw error;
        pass(decided);
        continue;
      }
      if (!going()) return;
      show(reviewing(review, sent + review.leftMs, outcome));
      return;
    }
  }
  function reviewing(review: Review, deadline: number, outcome?: CandidateOutcome): CandidateView {
    const { item, proof } = review;
    /** Too late to answer: the same entry is read again, so that the yes is for what it says now. */
    const again = (from: CandidateView) => run(from, going => next(going, { failure: "changed" }));
    const shown: CandidateView = { state: "review", item, ...(outcome ? { outcome } : {}),
      skip: () => void run(shown, going => { pass(later); return next(going); }),
      choose(decision) {
        if (!usable(shown)) return;
        if (performance.now() >= deadline) return void again(shown);
        const confirm: CandidateView = { state: "confirm", item, decision,
          cancel: () => { if (usable(confirm)) show(reviewing(review, deadline)); },
          confirm: () => performance.now() >= deadline ? void again(confirm) : void run(confirm, async going => {
            let said: CandidateOutcome = { done: decision };
            try {
              checkDecision(await port.decide(item.id, proof, decision, signal), item.id, proof, decision);
              pass(decided);
            } catch (error) {
              said = { failure: failureOf(error) };
            }
            if (going()) await next(going, said);
          }) };
        show(confirm);
      } };
    return shown;
  }
  return {
    /** From the first entry on. */
    load: () => run(null, going => { queue = []; cursor = null; more = true; decided.clear(); later.clear(); return next(going); }),
    /** After an error: on from where it stood, with the same entry first. */
    again() { const { outcome } = view; return run(view, going => next(going, outcome)); },
    /** An entry that was on the screen is still the first: it is read again, and is neither known to be decided nor put off. */
    waits: (id: string) => id === queue[0],
    /** A new entry was written. An entry on the screen stays; the new one comes before the end. */
    added() {
      fresh = false;
      if (view.state === "empty") { const { outcome } = view; void run(view, going => next(going, outcome)); }
    },
    dispose: () => controller.abort(),
  };
}
