/**
 * The chat of the person's own computer, as the web draws it: what the computer said (relay events) and what the person wrote from any
 * place (`GET /relay/sessions/:id/messages`), put together by the time of the server. Pure.
 */
const HOST = /^Braavo chat · (\S{1,60})$/;

export interface ComputerSession { id: string; host: string; ended: boolean; createdAt: string }

/** The readable chats, those still open first, then the newest; `sealed`: how many only a phone can read. */
export function computerChats(answer: unknown): { chats: ComputerSession[]; sealed: number } {
  const list = (answer as { sessions?: unknown } | null)?.sessions;
  const rows = (Array.isArray(list) ? list : []).filter((s): s is Record<string, unknown> => !!s && typeof s === "object");
  const chats = rows.flatMap(s => {
    const host = s.surface === "cli" && !s.sealed && s.cwd === undefined && typeof s.label === "string" ? HOST.exec(s.label)?.[1] : undefined;
    return host && typeof s.sessionId === "string" ? [{ id: s.sessionId, host, ended: s.status === "ended", createdAt: String(s.createdAt ?? "") }] : [];
  });
  return {
    chats: chats.sort((a, b) => Number(a.ended) - Number(b.ended) || (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0)),
    sealed: rows.filter(s => s.sealed === true && s.status !== "ended").length,
  };
}

export interface RelayEvent { seq: number; ts: string; type: string; state?: unknown; textB64?: unknown; summary?: unknown; commandId?: unknown; outcome?: unknown }
export interface Written { seq: number; at: string; text: string; commandId?: string }

/** Each event once, in the order of its number. An answer that came late or twice changes nothing. */
export function mergeEvents(held: readonly RelayEvent[], more: unknown): RelayEvent[] {
  const all = new Map(held.map(e => [e.seq, e]));
  for (const e of Array.isArray(more) ? more as RelayEvent[] : []) {
    if (e && typeof e === "object" && Number.isSafeInteger(e.seq) && typeof e.type === "string" && typeof e.ts === "string" && !all.has(e.seq)) all.set(e.seq, e);
  }
  return [...all.values()].sort((a, b) => a.seq - b.seq);
}

function decode(chunks: string[], more: boolean): string {
  const text = new TextDecoder();
  let out = "";
  for (const chunk of chunks) {
    try { out += text.decode(Uint8Array.from(atob(chunk), c => c.charCodeAt(0)), { stream: true }); } catch { /* not base64: left out */ }
  }
  return more ? out : out + text.decode();
}

export type Item =
  | { who: "me"; key: string; at: string; text: string; state: "sent" | "waiting" | "taken" | "refused" | "unknown"; why?: string }
  | { who: "computer"; key: string; text: string; state: "writing" | "done" | "stopped" | "error" };

/** The reason of a refusal, in the words of the texts. */
export const whyRefused = (outcome: string): string =>
  outcome === "refused_busy" || outcome === "refused_stale_turn" ? "busy" : outcome === "refused_expired" ? "expired"
    : outcome === "refused_redacted" ? "redacted" : outcome === "refused_program" ? "setup" : "notTaken";

/** The computer cuts its closing text at 4000 characters; what streamed before it is then the whole answer. */
const CUT = 3984;

export function receiptsOf(events: readonly RelayEvent[]): Map<string, string> {
  return new Map(events.flatMap(e => e.type === "command-receipt" && typeof e.commandId === "string" && typeof e.outcome === "string"
    ? [[e.commandId, e.outcome] as const] : []));
}

export function thread(events: readonly RelayEvent[], written: readonly Written[], ended = false): { items: Item[]; running: boolean } {
  const placed: { at: number; order: number; item: Item }[] = [];
  const put = (ts: string, order: number, item: Item) => placed.push({ at: Date.parse(ts) || 0, order, item });
  let open: { ts: string; seq: number; chunks: string[] } | null = null;
  let state: unknown = null;
  let lastSaid = 0;
  const close = (to: "writing" | "done" | "stopped" | "error", summary?: string) => {
    const turn = open!;
    open = null;
    const streamed = decode(turn.chunks, to === "writing");
    const text = summary === undefined || (to === "done" && summary.length >= CUT && streamed.length > summary.length) ? streamed : summary;
    // Nothing was said in it: a turn that was stopped at once, or one that only begins.
    if (text || to === "writing") put(turn.ts, turn.seq, { who: "computer", key: `c${turn.seq}`, text, state: to });
  };
  for (const e of events) {
    if (e.type === "status") {
      state = e.state;
      if (e.state === "running") open ??= { ts: e.ts, seq: e.seq, chunks: [] };
      else if (open) close("stopped");
    } else if (e.type === "output" && typeof e.textB64 === "string") {
      (open ??= { ts: e.ts, seq: e.seq, chunks: [] }).chunks.push(e.textB64);
    } else if (e.type === "agent-turn" && typeof e.summary === "string") {
      open ??= { ts: e.ts, seq: e.seq, chunks: [] };
      const failed = /^\s*error:\s*/i.exec(e.summary);
      close(failed ? "error" : "done", failed ? e.summary.slice(failed[0].length) : e.summary);
    } else continue;
    lastSaid = Math.max(lastSaid, Date.parse(e.ts) || 0);
  }
  const over = ended || state === "ended";
  const running = !over && (open !== null || state === "running");
  if (open) close(over ? "stopped" : "writing");

  const receipts = receiptsOf(events);
  for (const m of written) {
    const outcome = m.commandId ? receipts.get(m.commandId) : undefined;
    const mine = !outcome ? (m.commandId && (Date.parse(m.at) || 0) > lastSaid ? (over ? "unknown" : "waiting") : "sent")
      : outcome === "written" ? "taken" : outcome === "write_failed" ? "unknown" : "refused";
    put(m.at, -1, { who: "me", key: `m${m.seq}`, at: m.at, text: m.text, state: mine, ...(mine === "refused" ? { why: whyRefused(outcome!) } : {}) });
  }
  placed.sort((a, b) => a.at - b.at || a.order - b.order);
  return { items: placed.map(p => p.item), running };
}
