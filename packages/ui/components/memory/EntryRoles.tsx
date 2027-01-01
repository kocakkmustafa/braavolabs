"use client";
/** SOH-08: which agent roles get this entry, and the choice of an owner. Drawn once for each entry (`key`). */
import { useEffect, useId, useRef, useState } from "react";
import { useLocale } from "next-intl";
import type { MemoryConnection } from "../../lib/agent-memory/ports";
import { roleSetting, sameRoles, undecided, type Roles, type RoleView } from "../../lib/agent-memory/roles";
import { visible } from "../../lib/agent-memory/shape";
import { Action, Row, Said, useKeptFocus, useMemoryText } from "./parts";

function Choice({ view }: { view: Extract<RoleView, { state: "choosing" }> }) {
  const t = useMemoryText();
  const id = useId();
  const [every, setEvery] = useState(view.roles === null);
  const [picked, setPicked] = useState<readonly string[]>(view.roles ?? []);
  const wanted: Roles = every ? null : picked;
  const line = "bv-body flex items-center gap-2 min-h-11 min-w-0";
  return <>
    <fieldset className="min-w-0" style={{ margin: 0, padding: 0, border: 0 }}>
      <legend className="bv-caption">{t("roles")}</legend>
      <label className={line}><input type="radio" name={id} checked={every} onChange={() => setEvery(true)} />{t("rolesAll")}</label>
      <label className={line}><input type="radio" name={id} checked={!every} onChange={() => setEvery(false)} />{t("rolesOnly")}</label>
    </fieldset>
    {!every && <fieldset className="min-w-0" style={{ margin: 0, padding: 0, paddingInlineStart: 24, border: 0 }}>
      <legend className="sr-only">{t("rolesOnly")}</legend>
      {view.choices.map(({ role, gone }) => (
        <label key={role} className={line}>
          <input type="checkbox" checked={picked.includes(role)} onChange={event => setPicked(event.target.checked ? [...picked, role] : picked.filter(one => one !== role))} />
          <span className="min-w-0" style={{ overflowWrap: "anywhere" }}><bdi>{visible(role)}</bdi>{gone && <span className="bv-caption"> ({t("rolesGone")})</span>}</span>
        </label>
      ))}
      {picked.length === 0 && <p className="bv-caption">{t("rolesNone")}</p>}
    </fieldset>}
    <Row>
      <Action primary disabled={sameRoles(wanted && [...wanted].sort(), view.roles)} onClick={() => view.save(wanted)}>{t("rolesSave")}</Action>
      <Action onClick={view.cancel}>{t("cancel")}</Action>
    </Row>
  </>;
}

/** `onUndecided` tells whether a choice is open, at once with every change and when it goes. `closed`: none is opened now. */
export function EntryRoles({ connection, companyId, id, closed, onUndecided }: {
  connection: MemoryConnection; companyId: string; id: string; closed?: boolean; onUndecided: (undecided: boolean) => void;
}) {
  const t = useMemoryText();
  const locale = useLocale();
  const [view, setView] = useState<RoleView>({ state: "loading" });
  const tell = useRef(onUndecided);
  tell.current = onUndecided;
  useEffect(() => {
    const setting = roleSetting({ companyId, id, port: connection.roles, valid: connection.valid, publish: next => {
      setView(next);
      tell.current(undecided(next));
    } });
    void setting.load();
    return () => {
      setting.dispose();
      // Left with the choice open: the next entry begins without one.
      tell.current(false);
    };
  }, [connection, companyId, id]);
  const title = useId();
  const kept = useKeptFocus<HTMLDivElement>(view);
  const outcome = view.state === "shown" ? view.outcome : undefined;
  return (
    <div {...kept} role="group" aria-labelledby={title} className="grid gap-2 min-w-0" data-testid="entry-roles">
      <h4 id={title} className="bv-title">{t("rolesTitle")}</h4>
      <p className="bv-caption">{t("rolesHelp")}</p>
      <Said {...(outcome === "done" ? { good: t("rolesSaved") } : outcome ? { bad: t(outcome === "changed" ? "failures.changed" : "askFailed") } : {})} />
      {view.state === "loading" && <p role="status" className="bv-caption">{t("loading")}</p>}
      {view.state === "error" && <>
        <Said bad={t("error")} />
        <Row><Action onClick={view.retry}>{t("retry")}</Action></Row>
      </>}
      {view.state === "shown" && <>
        <p className="bv-body" data-testid="entry-roles-now" style={{ overflowWrap: "anywhere", color: "var(--color-on-surface)" }}>
          {view.roles === null ? t("rolesAll") : view.roles.length === 0 ? t("rolesNone")
            : t("rolesSome", { roles: new Intl.ListFormat(locale, { type: "conjunction" }).format(view.roles.map(role => visible(role))) })}
        </p>
        <Row><Action disabled={closed} onClick={view.choose}>{t("rolesChange")}</Action></Row>
      </>}
      {view.state === "choosing" && <Choice view={view} />}
    </div>
  );
}
