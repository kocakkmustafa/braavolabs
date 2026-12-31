"use client";
/** Entries that wait for a yes, one after the other, each with its exact text. */
import { useEffect, useRef, useState } from "react";
import { candidateReview, type CandidateView } from "../../lib/agent-memory/candidates";
import type { MemoryConnection } from "../../lib/agent-memory/ports";
import { About, Action, Exact, Row, Said, Section, useMemoryText } from "./parts";

export function MemoryCandidates({ connection, companyId, stamp, onAllowed }: {
  connection: MemoryConnection; companyId: string; /** Changes when a new entry was written. */ stamp: number; onAllowed: () => void;
}) {
  const t = useMemoryText();
  const [view, setView] = useState<CandidateView>({ state: "loading" });
  const review = useRef<ReturnType<typeof candidateReview> | null>(null);
  const allowed = useRef(onAllowed);
  allowed.current = onAllowed;
  useEffect(() => {
    const current = review.current = candidateReview({ companyId, port: connection.candidates, valid: connection.valid, publish: next => {
      setView(next);
      if (next.outcome && "done" in next.outcome && next.outcome.done === "APPROVE") allowed.current();
    } });
    void current.load();
    return () => current.dispose();
  }, [connection, companyId]);
  const state = useRef(view.state);
  state.current = view.state;
  // An entry on the screen stays; the new one comes at the end of the row.
  useEffect(() => { if (stamp && state.current === "empty") void review.current?.load(); }, [stamp]);

  const { outcome } = view;
  return (
    <Section title={t("waiting")} help={t("waitingHelp")} testId="memory-candidates" view={view}>
      <Said {...(!outcome ? {} : "done" in outcome ? { good: t(outcome.done === "APPROVE" ? "doneAllowed" : "doneDeclined") } : { bad: t(`failures.${outcome.failure}`) })} />
      {view.state === "loading" && <p role="status" className="bv-caption">{t("loading")}</p>}
      {view.state === "error" && <>
        <Said bad={t("error")} />
        <Row><Action onClick={() => void review.current?.load()}>{t("retry")}</Action></Row>
      </>}
      {view.state === "empty" && <p className="bv-caption">{t("noneWaiting")}</p>}
      {(view.state === "review" || view.state === "confirm") && <>
        <About type={view.item.type} updatedAt={view.item.updatedAt} />
        <Exact text={view.item.content} />
      </>}
      {view.state === "review" && <Row>
        <Action primary onClick={() => view.choose("APPROVE")}>{t("allow")}</Action>
        <Action onClick={() => view.choose("REJECT")}>{t("decline")}</Action>
        <Action onClick={view.skip}>{t("later")}</Action>
      </Row>}
      {view.state === "confirm" && <>
        <p className="bv-body">{t("confirmChoice")}</p>
        <Row>
          <Action primary onClick={view.confirm}>{t(view.decision === "APPROVE" ? "allow" : "decline")}</Action>
          <Action onClick={view.cancel}>{t("cancel")}</Action>
        </Row>
      </>}
    </Section>
  );
}
