/**
 * SOH-07: correct a saved entry and take that back, as the phone does it (mobile lib/memoryEdit.ts, memoryRecovery.ts). A
 * correction is a proposal beside the saved entry; the entry changes only when the proposal is approved in a step of its own.
 */
import { checkDecision, parseReview, REVIEW_MS, type Decision, type Proof, type Review } from "./review";
import { exact, failureOf, isId, isStamp, isText, sendable, type Entry, type Failure } from "./shape";

const version = "memory-edit.v1";
type Base = { version: typeof version; companyId: string; confirmed: true };
export type Edit = Base & (
  | { action: "PROPOSE"; updatedAt: string; content: string }
  | { action: "RESTORE"; updatedAt: string; previousId: string; previousUpdatedAt: string }
  | { action: "UNDO"; candidateId: string });

export type EditPort = Readonly<{
  /** Only where the server offers it: open corrections and the version before the last one. */
  recovery?: { pending(cursor: string | null, signal: AbortSignal): Promise<unknown>; previous(id: string, signal: AbortSignal): Promise<unknown> };
  edit(id: string, body: Edit, signal: AbortSignal): Promise<unknown>;
  preview(id: string, signal: AbortSignal): Promise<unknown>;
  decide(id: string, proof: Proof, decision: Decision, signal: AbortSignal): Promise<unknown>;
}>;

export type EditAction = Edit["action"] | Decision;
export type EditView =
  | { stage: "draft"; previous?: () => void; propose(content: string): void }
  | { stage: "busy" }
  | { stage: "pending"; content: string; withdraw(): void; review(): void }
  | { stage: "review"; content: string; withdraw(): void; choose(decision: Decision): void }
  | { stage: "confirm"; action: EditAction; content: string; confirm(): void; cancel(): void };
/** What is said over the list afterwards: what happened, or why it did not. */
export type Outcome = { done: "UNDO" | Decision } | { failure: Failure };

export const changed = (original: string, content: string): boolean => content !== original && sendable(content);

export type PendingPage = { items: { id: string; candidateId: string }[]; nextCursor: string | null };
/** The last id of a page is where the next one begins; a page that does not go on from `cursor` is refused. */
export function pendingPage(raw: unknown, cursor: string | null): PendingPage {
  const bad = () => new Error("Unexpected list of corrections");
  if (!exact(raw, ["version", "items", "nextCursor"]) || raw.version !== version || !Array.isArray(raw.items) || raw.items.length > 50) throw bad();
  let last = cursor ?? "";
  const parents = new Set<string>();
  const items = raw.items.map((row: unknown) => {
    if (!exact(row, ["id", "candidateId", "status"]) || row.status !== "CANDIDATE" || !isId(row.id) || !isId(row.candidateId) ||
        row.id === row.candidateId || parents.has(row.id) || row.candidateId <= last) throw bad();
    last = row.candidateId;
    parents.add(row.id);
    return { id: row.id, candidateId: row.candidateId };
  });
  if (raw.nextCursor !== null && (items.length !== 50 || raw.nextCursor !== last)) throw bad();
  return { items, nextCursor: raw.nextCursor };
}

function previousVersion(raw: unknown, parent: Entry) {
  const old = exact(raw, ["version", "id", "updatedAt", "previous"]) && raw.version === version && raw.id === parent.id && raw.updatedAt === parent.updatedAt ? raw.previous : null;
  if (!exact(old, ["id", "updatedAt", "content"]) || !isId(old.id) || old.id === parent.id || !isStamp(old.updatedAt) || !isText(old.content) ||
      old.content === parent.content) throw new Error("Unexpected earlier version");
  return { id: old.id, updatedAt: old.updatedAt, content: old.content };
}

/**
 * One editor belongs to one entry as it was just read. Every state is good for one press: a button of an earlier state, or an
 * answer that comes after the person has left, does nothing. Nothing is ever sent twice.
 */
export function memoryEditor({ companyId, parent, port, valid, publish, leave }: {
  companyId: string; parent: Entry; port: EditPort;
  /** False once the page, the company or the sign-in is another one. */
  valid: () => boolean;
  publish: (view: EditView) => void;
  /** The entry is over: back to the list, which is read again. */
  leave: (outcome: Outcome) => void;
}) {
  const controller = new AbortController();
  const { signal } = controller;
  const base = { version, companyId, confirmed: true } as const;
  let state: EditView;
  // A person may write for as long as they like; what is asked of them at the end is good for five minutes.
  let deadline = Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function limit(at: number) {
    clearTimeout(timer);
    deadline = at;
    if (at !== Infinity) timer = setTimeout(() => end({ failure: "changed" }), Math.max(0, at - performance.now()));
  }
  function dispose() {
    clearTimeout(timer);
    controller.abort();
  }
  function end(outcome: Outcome) {
    if (signal.aborted) return;
    dispose();
    leave(outcome);
  }
  function usable(expected: EditView) {
    if (signal.aborted || expected !== state) return false;
    if (!valid()) { dispose(); return false; }
    if (performance.now() < deadline) return true;
    end({ failure: "changed" });
    return false;
  }
  const show = (next: EditView) => { state = next; publish(next); };
  async function run(from: EditView, work: (going: () => boolean) => Promise<void>) {
    if (!usable(from)) return;
    const busy: EditView = { stage: "busy" };
    show(busy);
    try { await work(() => usable(busy)); } catch (error) { if (usable(busy)) end({ failure: failureOf(error) }); }
  }
  function confirm(action: EditAction, content: string, work: (going: () => boolean) => Promise<void>, back: () => EditView) {
    const next: EditView = { stage: "confirm", action, content,
      confirm: () => void run(next, work),
      cancel: () => { if (usable(next)) show(back()); } };
    limit(Math.min(deadline, performance.now() + REVIEW_MS));
    show(next);
  }
  /** The answer to an edit has to be about this entry and this proposal. */
  function candidateOf(raw: unknown, status: string, candidateId?: string) {
    if (!exact(raw, ["version", "id", "candidateId", "status"]) || raw.version !== version || raw.id !== parent.id || raw.status !== status ||
        !isId(raw.candidateId) || raw.candidateId === parent.id || (candidateId !== undefined && raw.candidateId !== candidateId)) throw new Error("Unexpected answer to a correction");
    return raw.candidateId;
  }

  function draft(): EditView {
    limit(Infinity);
    const next: EditView = { stage: "draft",
      previous: port.recovery && (() => void run(next, async going => {
        const answer = await port.recovery!.previous(parent.id, signal).catch((error: { status?: unknown } | null) => {
          if (error?.status === 404 && going()) return end({ failure: "noPrevious" });
          throw error;
        });
        if (!going()) return;
        const old = previousVersion(answer, parent);
        // Only the ids and dates go back: the server takes the text from its own copy.
        propose({ ...base, action: "RESTORE", updatedAt: parent.updatedAt, previousId: old.id, previousUpdatedAt: old.updatedAt }, old.content);
      })),
      propose(content) {
        if (usable(next) && changed(parent.content, content)) propose({ ...base, action: "PROPOSE", content, updatedAt: parent.updatedAt }, content);
      },
    };
    return next;
  }
  function propose(body: Extract<Edit, { action: "PROPOSE" | "RESTORE" }>, content: string) {
    confirm(body.action, content, async going => {
      const candidateId = candidateOf(await port.edit(parent.id, body, signal), "CANDIDATE");
      if (going()) show(pending(candidateId, content));
    }, draft);
  }
  function withdraw(from: EditView, candidateId: string, content: string, back: () => EditView) {
    if (!usable(from)) return;
    confirm("UNDO", content, async () => {
      candidateOf(await port.edit(parent.id, { ...base, action: "UNDO", candidateId }, signal), "DEPRECATED", candidateId);
      end({ done: "UNDO" });
    }, back);
  }
  function pending(candidateId: string, content: string): EditView {
    limit(Infinity);
    const next: EditView = { stage: "pending", content,
      withdraw: () => withdraw(next, candidateId, content, () => pending(candidateId, content)),
      review: () => void run(next, going => open(going, candidateId, content)) };
    return next;
  }
  async function open(going: () => boolean, candidateId: string, expected?: string) {
    const sent = performance.now();
    const review = parseReview(await port.preview(candidateId, signal), { id: candidateId, companyId, parent });
    if (!going()) return;
    if (expected !== undefined && review.item.content !== expected) return end({ failure: "changed" });
    // The time the answer took is part of the five minutes.
    limit(sent + review.leftMs);
    show(reviewing(candidateId, review));
  }
  function reviewing(candidateId: string, review: Review): EditView {
    const { proof, item: { content } } = review;
    const next: EditView = { stage: "review", content,
      withdraw: () => withdraw(next, candidateId, content, () => reviewing(candidateId, review)),
      choose(decision) {
        if (!usable(next)) return;
        confirm(decision, content, async () => {
          checkDecision(await port.decide(candidateId, proof, decision, signal), candidateId, proof, decision);
          end({ done: decision });
        }, () => reviewing(candidateId, review));
      } };
    return next;
  }

  const initial = state = draft();
  /** Goes on with a correction that was left open, for example after a lost answer. */
  return { initial, dispose, recover: (candidateId: string) => run(initial, going => open(going, candidateId)) };
}
