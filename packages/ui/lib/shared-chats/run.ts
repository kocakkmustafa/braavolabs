/** The chat of a run, as the web holds it. Pure. */
export interface RunMessage { id: string; role: "USER" | "ASSISTANT" | "SYSTEM"; content: string; createdAt: string; mine: boolean; revision: number }
export interface RunPage { messages: RunMessage[]; nextCursor: string | null }
/** Oldest first. `older`: where the next older page begins. */
export interface RunThread { messages: RunMessage[]; older: string | null }

const order = (a: RunMessage, b: RunMessage) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Each message once, in its newest form: a slow answer does not bring back the words from before an edit. */
export function merge(held: readonly RunMessage[], more: readonly RunMessage[]): RunMessage[] {
  const all = new Map(held.map(m => [m.id, m]));
  for (const m of more) if ((all.get(m.id)?.revision ?? -1) <= m.revision) all.set(m.id, m);
  return [...all.values()].sort(order);
}

/** The newest page, read again. When nothing of it is known, more was written in between than one page holds: begin anew, leave no gap. */
export function withNewest(held: RunThread | null, page: RunPage): RunThread {
  const joins = held && (page.nextCursor === null || page.messages.some(m => held.messages.some(h => h.id === m.id)));
  return joins ? { messages: merge(held.messages, page.messages), older: held.older } : { messages: merge([], page.messages), older: page.nextCursor };
}

export const withOlder = (held: RunThread, page: RunPage): RunThread => ({ messages: merge(held.messages, page.messages), older: page.nextCursor });
