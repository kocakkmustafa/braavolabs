"use client";
/** Entries that wait for a yes, one after the other, each with its exact text. */
import { useEffect, useRef, useState } from "react";
import { candidateReview, type CandidateView } from "../../lib/agent-memory/candidates";
import type { MemoryConnection } from "../../lib/agent-memory/ports";
import { EntryRoles } from "./EntryRoles";
import { About, Action, Exact, Row, Said, Section, useMemoryText } from "./parts";

export function MemoryCandidates({ connection, companyId, roles, stamp, onAllowed }: {
  connection: MemoryConnection; companyId: string; roles: boolean; /** Changes when a new entry was written. */ stamp: number; onAllowed: () => void;
}) {
  const t = useMemoryText();
  const [view, setView] = useState<CandidateView>({ state: "loading" });
  /** The entry whose choice of roles is open. */
  const [choosing, setChoosing] = useState<string | null>(null);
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
  useEffect(() => { if (stamp) review.current?.added(); }, [stamp]);

  const { outcome } = view;
  // A yes while a choice is open would give the entry to the roles of before, not to the ones on the screen.
  const wait = roles && (view.state === "review" || view.state === "confirm") && choosing === view.item.id;
  return (
    <Section title={t("waiting")} help={t("waitingHelp")} testId="memory-candidates" view={view}>
      <Said {...(!outcome ? {} : "done" in outcome ? { good: t(outcome.done === "APPROVE" ? "doneAllowed" : "doneDeclined") } : { bad: t(`failures.${outcome.failure}`) })} />
      {view.state === "loading" && <p role="status" className="bv-caption">{t("loading")}</p>}
      {view.state === "error" && <>
        <Said bad={t("error")} />
        <Row><Action onClick={() => void review.current?.load()}>{t("retry")}</Action></Row>
      </>}
      {view.state === "empty" && <p className="bv-caption">{t(view.later ? "onlyLater" : "noneWaiting")}</p>}
      {view.state === "empty" && view.later && <Row><Action onClick={() => void review.current?.load()}>{t("showLater")}</Action></Row>}
      {(view.state === "review" || view.state === "confirm") && <>
        <About entry={view.item} />
        <Exact text={view.item.content} />
        {/* Before the yes, so that an entry never goes to a role it is not meant for. */}
        {roles && <EntryRoles key={view.item.id} connection={connection} companyId={companyId} id={view.item.id}
          onUndecided={open => setChoosing(open ? view.item.id : null)} />}
        {wait && <p role="status" className="bv-caption" data-testid="roles-first">{t("rolesFirst")}</p>}
      </>}
      {view.state === "review" && <Row>
        <Action primary disabled={wait} onClick={() => view.choose("APPROVE")}>{t("allow")}</Action>
        <Action onClick={() => view.choose("REJECT")}>{t("decline")}</Action>
        <Action onClick={view.skip}>{t("later")}</Action>
      </Row>}
      {view.state === "confirm" && <>
        <p className="bv-body">{t("confirmChoice")}</p>
        <Row>
          <Action primary disabled={wait && view.decision === "APPROVE"} onClick={view.confirm}>{t(view.decision === "APPROVE" ? "allow" : "decline")}</Action>
          <Action onClick={view.cancel}>{t("cancel")}</Action>
        </Row>
      </>}
    </Section>
  );
}
