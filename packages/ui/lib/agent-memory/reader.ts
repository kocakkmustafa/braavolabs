/** The saved entries of one company: one view at a time, read again on every step, never kept (mobile lib/savedMemory.ts). */
import { memoryEditor, pendingPage, type EditPort, type EditView, type Outcome, type PendingPage } from "./edit";
import { entry, type Entry } from "./shape";

export type SavedPort = Readonly<{
  list(signal: AbortSignal): Promise<unknown>;
  detail(id: string, signal: AbortSignal): Promise<unknown>;
  /** Only for somebody the server lets correct entries. */
  edits?: EditPort;
}>;
export type SavedView =
  | { state: "loading" | "error" }
  | { state: "list"; rows: Entry[]; outcome?: Outcome }
  | ({ state: "pending" } & PendingPage)
  /** With an `outcome` the editor has ended and the entry stayed: see `stays`. */
  | { state: "detail"; entry: Entry; editor?: EditView; outcome?: Outcome };

/** `stays`: something else about the open entry is not finished yet. What ends without success then ends the editor only, never the entry. */
export function savedReader(companyId: string, port: SavedPort, valid: () => boolean, publish: (view: SavedView) => void, stays: () => boolean = () => false) {
  let editor: ReturnType<typeof memoryEditor> | undefined;
  let request: AbortController | undefined;
  let disposed = false;
  let view: SavedView = { state: "loading" };
  const show = (next: SavedView) => { view = next; if (!disposed) publish(next); };

  /** `from`: the view whose button was pressed. One that is no longer on the screen starts nothing. */
  async function go(from: SavedView | null, work: (signal: AbortSignal) => Promise<SavedView | null>) {
    if (disposed || !valid() || (from && from !== view)) return;
    editor?.dispose();
    editor = undefined;
    request?.abort();
    const current = request = new AbortController();
    show({ state: "loading" });
    const mine = () => request === current && !disposed && valid();
    try {
      const next = await work(current.signal);
      if (next && mine()) show(next);
    } catch {
      if (mine()) show({ state: "error" });
    }
  }
  const list = (from: SavedView | null, outcome?: Outcome) => go(from, async signal => {
    const raw = await port.list(signal);
    if (!Array.isArray(raw) || raw.length > 50) throw new Error("Unexpected list of entries");
    const rows = raw.map(entry);
    if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error("Unexpected list of entries");
    return { state: "list", rows, ...(outcome ? { outcome } : {}) };
  });
  const open = (from: SavedView, id: string, candidateId?: string) => go(from, async signal => {
    const detail = entry(await port.detail(id, signal));
    if (detail.id !== id) throw new Error("Unexpected entry");
    if (signal.aborted || disposed || !valid()) return null;
    if (port.edits) {
      editor = memoryEditor({ companyId, parent: detail, port: port.edits, valid: () => !disposed && valid(),
        publish: next => show({ state: "detail", entry: detail, editor: next }), leave(outcome) {
          if ("failure" in outcome && stays()) show({ state: "detail", entry: detail, outcome });
          else void list(null, outcome);
        } });
      if (candidateId) { await editor.recover(candidateId); return null; }
    }
    return { state: "detail", entry: detail, ...(editor ? { editor: editor.initial } : {}) };
  });
  const recovery = port.edits?.recovery;
  return {
    list: (from: SavedView | null = null) => list(from),
    open: (from: SavedView, id: string) => {
      if (from.state === "list" && from.rows.some(row => row.id === id)) return open(from, id);
      const row = from.state === "pending" ? from.items.find(item => item.id === id) : undefined;
      return row ? open(from, id, row.candidateId) : Promise.resolve();
    },
    pending: recovery && ((from: SavedView) => {
      const cursor = from.state === "pending" ? from.nextCursor : null;
      return from.state === "pending" && !cursor ? Promise.resolve()
        : go(from, async signal => ({ state: "pending", ...pendingPage(await recovery.pending(cursor, signal), cursor) }));
    }),
    dispose() {
      disposed = true;
      editor?.dispose();
      request?.abort();
    },
  };
}
