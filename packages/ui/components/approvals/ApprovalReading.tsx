import { isMakeReplay, type ControlReview } from "../../lib/inboxActions";
import { blockedKey, onlyNoOf } from "../../lib/approvalOpen";
import { contentCut, escapeTexts, externalControl, hiddenFields, makeResumeForGood, outsideAsk, outsideBills, ownContent, yesFell, type ReadableApproval } from "../../lib/approvalReading";
import { mediaIdOf } from "../../lib/kept-media";
import { KeptMediaBox } from "../runs/KeptMedia";

type T = (key: string, values?: Record<string, string | number>) => string;
const text: React.CSSProperties = { margin: 0, fontSize: 13, whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--color-on-surface)" };
const note: React.CSSProperties = { margin: 0, fontSize: 13, fontWeight: 600, overflowWrap: "anywhere", color: "var(--color-on-surface)" };
const label: React.CSSProperties = { margin: 0, fontSize: 12, fontWeight: 600, color: "var(--color-on-surface-variant)" };

/** What of an approval is not on its card, said on the card: the same on every web approval (`lib/approvalReading.ts`). */
export default function ApprovalReading({ approval, t, undoShown = false }: {
  approval: ReadableApproval & { description?: string | null; controlReview?: ControlReview | null }; t: T;
  /** The card already has its own line about undoing (the approval centre's sheet). */
  undoShown?: boolean;
}) {
  const { target: escape, agentText } = escapeTexts(approval);
  const target = escape ?? externalControl(approval)?.target ?? null;
  const hidden = hiddenFields(approval);
  const cut = contentCut(approval);
  const onlyNo = onlyNoOf(approval as { id?: unknown; onlyNo?: string });
  const replay = isMakeReplay(approval);
  const outside = outsideAsk(approval);
  const again = yesFell(approval);
  const bill = outsideBills(approval);
  const media = mediaIdOf(ownContent(approval.artifact));
  const forGood = !undoShown && makeResumeForGood(approval);
  if (!forGood && !media && !again && !bill && !outside && !target && !agentText && !hidden && !cut && !replay) return null;
  const say = (key: string, values?: Record<string, string | number>) => t(`app.approvals.reading.${key}`, values);
  return (
    <div data-testid="approval-reading" style={{ display: "grid", gap: 8, margin: "10px 0" }}>
      {again && <p role="note" data-testid="approval-asked-again" style={note}>{say("askedAgain")}</p>}
      {bill && <p role="note" data-testid="approval-outside-bill" style={note}>{say("outsideBill")}</p>}
      {outside && (
        <div data-testid="approval-outside" style={{ display: "grid", gap: 6 }}>
          <p role="note" style={note}>{say("outsideBy", { program: outside.program, platform: outside.platform })}</p>
          <p style={label}>{say("outsideText")}</p>
          <blockquote dir="auto" data-testid="approval-outside-text" style={{ ...text, paddingInlineStart: 10, borderInlineStart: "3px solid var(--color-outline-variant)" }}>{outside.text}</blockquote>
          <p style={text}>{say("outsideEffect")}</p>
        </div>
      )}
      {media && <KeptMediaBox key={media} id={media} />}
      {forGood && <p role="note" data-testid="approval-no-undo" style={note}>{t("app.approvalCenter.reversibleNo")}</p>}
      {replay && <p role="note" data-testid="approval-make-replay" style={note}>{say("makeReplay")}</p>}
      {target && <div><p style={label}>{say("target")}</p><p style={{ ...text, fontFamily: "var(--font-mono, monospace)" }}><bdi dir="ltr">{target}</bdi></p></div>}
      {agentText && <div><p style={label}>{say("agentText")}</p><p dir="auto" style={text}>{agentText}</p></div>}
      {hidden && (
        <div data-testid="approval-hidden">
          {hidden.names.length > 0 && <p style={note}>{say("valuesHidden")} <bdi dir="ltr">{hidden.names.join(", ")}</bdi></p>}
          {hidden.more > 0 && <p style={note}>{say("valuesUnnamed", { n: hidden.more })}</p>}
        </div>
      )}
      {onlyNo ? <p role="alert" data-testid="approval-only-no" style={note}>{t(blockedKey(onlyNo))}</p>
        : cut && <p role="note" data-testid="approval-cut" style={note}>{say(ownContent(approval.artifact)?.changed ? "changed" : "cut")}</p>}
    </div>
  );
}
