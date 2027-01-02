"use client";
/** SOH-07: the saved entries of a company, one of them in full, a correction of it and the way back. Server: modules/memory/edit.ts. */
import { useEffect, useRef, useState } from "react";
import { changed, type EditAction, type EditView, type Outcome } from "../../lib/agent-memory/edit";
import type { MemoryConnection } from "../../lib/agent-memory/ports";
import { savedReader, type SavedView } from "../../lib/agent-memory/reader";
import { LIMIT, visible, type Entry } from "../../lib/agent-memory/shape";
import { EntryRoles } from "./EntryRoles";
import { About, Action, Exact, Row, Said, Section, useMemoryText } from "./parts";

const ACTIONS = { PROPOSE: "propose", RESTORE: "restore", UNDO: "withdraw", APPROVE: "replace", REJECT: "rejectEdit" } as const;
const DONE = { UNDO: "doneWithdrawn", APPROVE: "doneReplaced", REJECT: "doneRejected" } as const;
type Kept = { kept: string; keep: (text: string) => void };

function Draft({ entry, editor, kept, keep }: { entry: Entry; editor: Extract<EditView, { stage: "draft" }> } & Kept) {
  const t = useMemoryText();
  const [text, setText] = useState(kept);
  return <>
    <p className="bv-caption">{t("editNote")}</p>
    <textarea dir="auto" className="bv-input" rows={5} value={text} aria-label={t("newText")} autoComplete="off"
      onChange={event => { setText(event.target.value); keep(event.target.value); }} />
    <p className="bv-caption"><bdi dir="ltr">{text.length} / {LIMIT}</bdi></p>
    <Row>
      <Action primary disabled={!changed(entry.content, text)} onClick={() => editor.propose(text)}>{t("propose")}</Action>
      {/* Only over an untouched text: the earlier version would take the place of what is being written. */}
      {editor.previous && <Action disabled={text !== entry.content} onClick={editor.previous}>{t("previous")}</Action>}
    </Row>
  </>;
}

/** What ends with the entry closed. */
const CLOSES: readonly EditAction[] = ["UNDO", "APPROVE", "REJECT"];

/** `wait`: the choice of its roles beside it is open. A decision closes the entry, and the choice would be gone with it. */
function Editor({ entry, editor, wait, ...draft }: { entry: Entry; editor: EditView; wait: boolean } & Kept) {
  const t = useMemoryText();
  const held = wait && (editor.stage === "pending" || editor.stage === "review" || (editor.stage === "confirm" && CLOSES.includes(editor.action)));
  if (editor.stage === "draft") return <Draft entry={entry} editor={editor} {...draft} />;
  if (editor.stage === "busy") return <p role="status" className="bv-caption">{t("loading")}</p>;
  return <>
    <h3 className="bv-title">{t(editor.stage === "confirm" && editor.action === "RESTORE" ? "previous" : "proposed")}</h3>
    <Exact text={editor.content} />
    {editor.stage === "pending" && <Row>
      <Action primary onClick={editor.review}>{t("reviewEdit")}</Action>
      <Action disabled={held} onClick={editor.withdraw}>{t("withdraw")}</Action>
    </Row>}
    {editor.stage === "review" && <Row>
      <Action primary disabled={held} onClick={() => editor.choose("APPROVE")}>{t("replace")}</Action>
      <Action disabled={held} onClick={() => editor.choose("REJECT")}>{t("rejectEdit")}</Action>
      <Action disabled={held} onClick={editor.withdraw}>{t("withdraw")}</Action>
    </Row>}
    {editor.stage === "confirm" && <>
      <p className="bv-body">{t("confirmChoice")}</p>
      <Row>
        <Action primary disabled={held} onClick={editor.confirm}>{t(ACTIONS[editor.action])}</Action>
        <Action onClick={editor.cancel}>{t("cancel")}</Action>
      </Row>
    </>}
    {held && <p role="status" className="bv-caption" data-testid="roles-first">{t("rolesOpen")}</p>}
  </>;
}

const said = (t: (key: string) => string, outcome?: Outcome) => !outcome ? {} : "done" in outcome ? { good: t(DONE[outcome.done]) } : { bad: t(`failures.${outcome.failure}`) };

/** `stamp` changes when entries were decided elsewhere on the page: an open list is read again, an open entry stays. */
export function SavedMemory({ connection, companyId, edit, recovery, roles, stamp }: {
  connection: MemoryConnection; companyId: string; edit: boolean; recovery: boolean; roles: boolean; stamp: number;
}) {
  const t = useMemoryText();
  const [view, setView] = useState<SavedView>({ state: "loading" });
  /** The entry whose choice of roles is open. */
  const [choosing, setChoosing] = useState<string | null>(null);
  /** The same, known at once: the reader asks between two drawings. */
  const open = useRef(false);
  const choose = (id: string | null) => { open.current = id !== null; setChoosing(id); };
  const reader = useRef<ReturnType<typeof savedReader> | null>(null);
  const shown = useRef(view);
  shown.current = view;
  // What somebody has written into an entry outlives a refusal; it is gone with the page.
  const drafts = useRef(new Map<string, string>());
  useEffect(() => {
    const current = reader.current = savedReader(companyId, connection.saved({ edit, recovery }), connection.valid, setView, () => open.current);
    drafts.current.clear();
    void current.list();
    return () => current.dispose();
  }, [connection, companyId, edit, recovery]);
  useEffect(() => { if (stamp && shown.current.state === "list") void reader.current?.list(shown.current); }, [stamp]);

  const back = <Row><Action onClick={() => void reader.current?.list(view)}>{t("back")}</Action></Row>;
  return (
    <Section title={t("saved")} help={t("savedHelp")} testId="saved-memory" view={view}>
      {view.state === "loading" && <p role="status" className="bv-caption">{t("loading")}</p>}
      {view.state === "error" && <>
        <Said bad={t("error")} />
        <Row><Action onClick={() => void reader.current?.list(view)}>{t("retry")}</Action></Row>
      </>}
      {view.state === "list" && <>
        <Said {...said(t, view.outcome)} />
        {view.rows.length === 0 ? <p className="bv-caption">{t("empty")}</p> : (
          <ul className="grid gap-2" style={{ margin: 0, padding: 0, listStyle: "none" }}>
            {view.rows.map(row => (
              <li key={row.id} className="min-w-0">
                <button type="button" className="bv-btn bv-btn-ghost w-full min-h-11" onClick={() => void reader.current?.open(view, row.id)}
                  style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 4, justifyItems: "start", textAlign: "start", whiteSpace: "normal", height: "auto", padding: 12 }}>
                  <span dir="auto" className="bv-body line-clamp-2" style={{ overflowWrap: "anywhere", color: "var(--color-on-surface)" }}>{visible(row.content)}</span>
                  <About entry={row} />
                </button>
              </li>
            ))}
          </ul>
        )}
        {recovery && <Row><Action onClick={() => void reader.current?.pending?.(view)}>{t("pending")}</Action></Row>}
      </>}
      {view.state === "pending" && <>
        <h3 className="bv-title">{t("pending")}</h3>
        {view.items.length === 0 && <p className="bv-caption">{t("noPending")}</p>}
        <Row>
          {view.items.map((item, index) => <Action key={item.candidateId} onClick={() => void reader.current?.open(view, item.id)}>{t("pendingItem", { number: index + 1 })}</Action>)}
          {view.nextCursor && <Action onClick={() => void reader.current?.pending?.(view)}>{t("next")}</Action>}
        </Row>
        {back}
      </>}
      {view.state === "detail" && <>
        <About entry={view.entry} />
        <Exact text={view.entry.content} />
        {/* The time of a review ran out, or a step was refused, beside an open choice of roles: the choice stays where it is. */}
        {view.outcome && <div className="grid gap-2" data-testid="edit-ended">
          <Said {...said(t, view.outcome)} />
          {roles && choosing === view.entry.id && <p role="status" className="bv-caption">{t("rolesOpen")}</p>}
        </div>}
        {view.editor && <Editor key={view.entry.id} entry={view.entry} editor={view.editor} wait={roles && choosing === view.entry.id}
          kept={drafts.current.get(view.entry.id) ?? view.entry.content} keep={text => { drafts.current.set(view.entry.id, text); }} />}
        {roles && <EntryRoles key={`roles-${view.entry.id}`} connection={connection} companyId={companyId} id={view.entry.id}
          closed={view.editor?.stage === "busy"} onUndecided={undecided => choose(undecided ? view.entry.id : null)} />}
        {back}
      </>}
    </Section>
  );
}
