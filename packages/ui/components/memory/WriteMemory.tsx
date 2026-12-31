"use client";
/** SOH-06: a person writes something down for the agents. It is kept only after a yes to exactly the text on the screen. */
import { useEffect, useId, useRef, useState } from "react";
import { writeMemory } from "../../lib/agent-memory/capture";
import type { MemoryConnection } from "../../lib/agent-memory/ports";
import { LIMIT, sendable, TYPES, type MemoryType } from "../../lib/agent-memory/shape";
import { Action, Exact, Row, Said, Section, useMemoryText } from "./parts";

type Step = "write" | "confirm" | "busy" | "done" | "failed";

export function WriteMemory({ connection, companyId, onWritten }: { connection: MemoryConnection; companyId: string; onWritten: () => void }) {
  const t = useMemoryText();
  const id = useId();
  const [type, setType] = useState<MemoryType>("SEMANTIC");
  const [content, setContent] = useState("");
  const [step, setStep] = useState<Step>("write");
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => { running.current?.abort(); running.current = null; }, []);

  async function save() {
    if (running.current || step !== "confirm") return;
    const { signal } = running.current = new AbortController();
    setStep("busy");
    let next: Step = "done";
    try { await writeMemory(connection.capture, { companyId, type, content }, true, signal); } catch { next = "failed"; }
    if (signal.aborted) return;
    running.current = null;
    if (next === "done") setContent("");
    setStep(next);
    // Also after a lost answer: the entry may be there.
    onWritten();
  }

  const asking = step === "confirm" || step === "busy";
  return (
    <Section title={t("write")} help={t("writeHelp")} testId="write-memory" view={step}>
      <Said good={step === "done" ? t("written") : step === "busy" ? t("saving") : ""} bad={step === "failed" ? t("writeFailed") : ""} />
      {asking ? <>
        <p className="bv-body">{t("confirmText", { type: t(`types.${type}`) })}</p>
        <Exact text={content} />
        {step === "confirm" && <Row>
          <Action primary onClick={() => void save()}>{t("save")}</Action>
          <Action onClick={() => setStep("write")}>{t("cancel")}</Action>
        </Row>}
      </> : <>
        <label htmlFor={`${id}-type`} className="bv-caption">{t("type")}</label>
        <select id={`${id}-type`} className="bv-input min-h-11" value={type} onChange={event => setType(event.target.value as MemoryType)}>
          {TYPES.map(option => <option key={option} value={option}>{t(`types.${option}`)}</option>)}
        </select>
        <label htmlFor={`${id}-text`} className="bv-caption">{t("text")}</label>
        <textarea id={`${id}-text`} dir="auto" className="bv-input" rows={4} value={content} autoComplete="off" onChange={event => setContent(event.target.value)} />
        <p className="bv-caption"><bdi dir="ltr">{content.length} / {LIMIT}</bdi></p>
        <Row><Action primary disabled={!sendable(content)} onClick={() => setStep("confirm")}>{t("check")}</Action></Row>
      </>}
    </Section>
  );
}
