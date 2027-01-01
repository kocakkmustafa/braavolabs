// MCP_RUN_AUTHORITY: a step gets a connector tool only under a permission of the person who started its run
// (tool-authority.ts). This module gives nothing and decides nothing: it says which tools of the agent the step went
// without, and why, to the agent, to the person who reads the run, and for a run nobody started to the people of its
// company. The reasons are read after the decision, so a reason that cannot be read never opens a tool.
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import type { ToolDefinition } from "../agent/registry";
import { parseConnectorToolName } from "./dynamic-tools";

export type WithheldReason = "switched_off" | "no_person" | "begun_before" | "starter_changed" | "repeated_step" |
  "signed_in_connector" | "no_permission" | "not_free" | "unreadable";

const WHY: Record<WithheldReason, string> = {
  switched_off: "The permissions for connector tools were switched off after this run began.",
  no_person: "This run was started without a person, by a schedule or another program, and connector tools are given only to a run that a person starts.",
  begun_before: "This run began before permissions for connector tools were in use. Only a run that a person starts from now on can get them.",
  starter_changed: "The run was handed to somebody else, and the permission belongs to the person who started it.",
  repeated_step: "A single step that is run again after its run ended gets no connector tools.",
  signed_in_connector: "The connector is signed in with an account (OAuth), and such a connector is not given to a run at the moment.",
  no_permission: "No valid permission of the person who started the run could be used for them: none was given, it is over, a rule or the spending limit of the connector forbids it, or it could not be checked at that moment.",
  not_free: "Under the spending limit a connector without a spend cap of its own is used only when an administrator has marked it as free and it has not reported a cost. The mark is set in the web app under Settings, Integrations.",
  unreadable: "Why could not be read.",
};

/** A call whose permission did not hold any more (over, renewed, or forbidden by a rule or a limit) while the step was working. The agent gets it as the answer of the tool, the person in the step. */
export const PERMISSION_OVER = "there is no valid permission for this connector tool any more, so it was not called; do not call it again in this step";

export type WithheldRun = {
  id: string; trigger: string | null; status: string; ownerUserId: string | null; mcpActor: { userId: string | null } | null;
};

/** Who started the run under the switch. The worker has no tenant of its own, and unbound the policy of this table shows no row. */
export async function starterMark(runId: string, tenantId: string): Promise<{ userId: string | null } | null> {
  return runWithTenant(tenantId, async () => await prisma.mcpRunActor.findFirst({ where: { runId, tenantId }, select: { userId: true } }));
}

/** What holds for every tool of the run; null when it depends on the tool. */
export function runReason(run: WithheldRun, on = process.env.MCP_RUN_AUTHORITY === "true"): WithheldReason | null {
  if (!on) return "switched_off";
  if (run.trigger !== "manual") return "no_person";
  if (!run.mcpActor) return run.ownerUserId ? "begun_before" : "no_person";
  if (run.mcpActor.userId !== run.ownerUserId) return "starter_changed";
  return ["COMPLETED", "FAILED", "CANCELLED"].includes(run.status) ? "repeated_step" : null;
}

const MAX_NAMES = 10;
const safe = (value: string) => value.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 100);
function named(names: string[]): string {
  const more = names.length - MAX_NAMES;
  return names.slice(0, MAX_NAMES).join(", ") + (more > 0 ? ` and ${more} more` : "");
}
/** "read (github)": the remote tool and its connector. */
function forPerson(name: string): string {
  const parsed = parseConnectorToolName(name);
  return parsed ? `${safe(parsed.remoteName)} (${safe(parsed.slug)})` : safe(name);
}

const NOTE_START = "Connector tools that are NOT available to you in this step: ";
const NOTE_MIDDLE = ". Do not call them and never write as if they had been used. If the task needs one of them, do the part you can do without it and ";
const NOTE_END = "say plainly in your answer what was not done.";

export type Withheld = { reason: WithheldReason; names: string[] };
export type WithheldNote = { agent: string; person: string };

export function withheldNote(groups: readonly Withheld[], resumed: boolean): WithheldNote {
  const all = groups.flatMap(g => g.names);
  const start = resumed ? "When this step went on, it had to do without these connector tools" : "This step had to do without these connector tools";
  return {
    person: groups.map(g => `${start}: ${named(g.names.map(forPerson))}. ${WHY[g.reason]}`).join(" "),
    agent: `${NOTE_START}${named(all.map(safe))}${NOTE_MIDDLE}${NOTE_END}`,
  };
}

/** The note when what the run may use could not be read at all: every connector tool the agent lists is missing. */
export function unreadNote(listed: readonly string[], resumed: boolean): WithheldNote | null {
  const names = listed.filter(name => parseConnectorToolName(name));
  return names.length > 0 ? withheldNote([{ reason: "unreadable", names }], resumed) : null;
}

type Message = { role: string; content?: unknown };
const literally = (text: string) => text.replace(/[.]/g, "\\$&");
const NAMES = "[A-Za-z0-9_.,-]+(?: [A-Za-z0-9_.,-]+)*";
/** A whole note as withheldNote writes it with the blank line withNote puts before it. No open-ended space: it is read over long texts. */
const OLD_NOTE = new RegExp(`(?:\\n\\n)?(${literally(NOTE_START)}${NAMES}${literally(NOTE_MIDDLE + NOTE_END)})`, "g");
/** `content` without the notes of earlier legs that say something else than `note`. */
const withoutOldNotes = (content: string, note: string | null) => content.replace(OLD_NOTE, (all: string, old: string) => old === note ? all : "");

/**
 * The note for a step that goes on with messages it already has. Said once. What an earlier leg was told and no longer holds is
 * taken out: a tool that is given again is not forbidden by an old sentence.
 */
export function withNote<M extends Message>(before: M[], note: string | null): M[] {
  const old = (m: M) => m?.role === "user" && typeof m.content === "string" && withoutOldNotes(m.content, note) !== m.content;
  const messages = !before.some(old) ? before : before
    .map(m => old(m) ? { ...m, content: withoutOldNotes(m.content as string, note) } : m)
    .filter(m => m?.content !== "" || m.role !== "user");
  if (note === null || messages.some(m => typeof m?.content === "string" && m.content.includes(note))) return messages;
  const last = messages[messages.length - 1];
  if (last?.role === "user" && typeof last.content === "string") {
    return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${note}` }];
  }
  return [...messages, { role: "user", content: note } as M];
}

async function groupsOf(run: WithheldRun, tenantId: string, names: string[]): Promise<Withheld[]> {
  const whole = runReason(run);
  if (whole) return [{ reason: whole, names }];
  try {
    const installs = await runWithTenant(tenantId, async () => await prisma.tenantConnector.findMany({
      where: { tenantId, connector: { authMethod: "OAUTH2", slug: { in: names.flatMap(n => parseConnectorToolName(n)?.slug ?? []) } } },
      select: { id: true, profile: true, connector: { select: { slug: true } } },
    }));
    const signedIn = (name: string) => {
      const parsed = parseConnectorToolName(name);
      return installs.some(i => i.connector.slug === parsed?.slug &&
        (parsed.installationId ? i.id === parsed.installationId : i.profile === "default"));
    };
    return [
      { reason: "signed_in_connector" as const, names: names.filter(signedIn) },
      { reason: "no_permission" as const, names: names.filter(n => !signedIn(n)) },
    ].filter(g => g.names.length > 0);
  } catch (err) {
    logger.warn({ runId: run.id, err }, "withheld connector tools: the reason could not be read");
    return [{ reason: "unreadable", names }];
  }
}

export type WithheldStep = {
  tenantId: string; companyId: string; pipelineId: string; run: WithheldRun; stepId: string; stepIndex: number; resumed: boolean;
};

/**
 * Says what this step goes without; null when it has everything its agent lists. Never throws. `unmarked`: what was not listed at all,
 * because its connector has no spend cap and is not marked as free (connector-spend.ts, closedWithoutMark).
 */
export async function tellWithheld(
  step: WithheldStep, listed: readonly ToolDefinition[], given: readonly ToolDefinition[], unmarked: string[] = [],
): Promise<WithheldNote | null> {
  const has = new Set(given.map(t => t.name));
  const names = listed.map(t => t.name).filter(name => !has.has(name));
  if (names.length + unmarked.length === 0) return null;
  const { tenantId, run } = step;
  const groups: Withheld[] = [
    ...(unmarked.length > 0 ? [{ reason: "not_free" as const, names: unmarked }] : []),
    ...(names.length > 0 ? await groupsOf(run, tenantId, names) : []),
  ];
  const note = withheldNote(groups, step.resumed);
  try {
    const line = { tenantId, action: "run.connector_withheld", resource: "run", resourceId: run.id };
    // A step that waits again and again says it once.
    const said = step.resumed && await prisma.activityLog.findFirst({
      where: { ...line, AND: [{ details: { path: ["stepId"], equals: step.stepId } }, { details: { path: ["message"], equals: note.person } }] },
      select: { id: true },
    });
    if (!said) {
      await prisma.activityLog.create({ data: { ...line, actor: "system", details: {
        stepId: step.stepId, stepIndex: step.stepIndex, pipelineId: step.pipelineId, reasons: groups.map(g => g.reason), message: note.person,
      } } });
    }
  } catch (err) {
    logger.warn({ runId: run.id, err }, "withheld connector tools: activity log failed (the step still says it)");
  }
  if (groups.some(g => g.reason === "no_person")) {
    const { notifyConnectorsWithheld } = await import("./withheld-notice");
    // Not waited for: a slow push service does not hold up the step. It never throws.
    void notifyConnectorsWithheld({ tenantId, companyId: step.companyId, pipelineId: step.pipelineId, runId: run.id });
  }
  return note;
}

/** The other two answers of a refused call: nothing says that its permission is over. */
export const PERMISSION_WAITS = "the run was waiting for a person, so this connector tool was not called; when the run goes on, call it again if it is still needed";
export const PERMISSION_UNREAD = "the permission to use this connector tool could not be checked just now, so it was not called";

/** What a refused call answers. The refusal stands already; this only finds its words. */
export async function refusalText(err: unknown, runId: string | undefined, tenantId: string): Promise<string> {
  // The authority refuses with a 404; everything else is a read that failed.
  if ((err as { statusCode?: unknown } | null)?.statusCode !== 404) return PERMISSION_UNREAD;
  try {
    const run = runId ? await prisma.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } }) : null;
    return run?.status === "WAITING_APPROVAL" || run?.status === "PAUSED" ? PERMISSION_WAITS : PERMISSION_OVER;
  } catch {
    return PERMISSION_UNREAD;
  }
}

/** permissionOverText over every leg of the step: the calls of a leg that ended with a wait stand only on the row of the step. */
export async function permissionOverInStep(runStepId: string, tenantId: string): Promise<string> {
  try {
    const rows = await prisma.toolCall.findMany({
      where: { runStepId, error: { contains: PERMISSION_OVER }, runStep: { run: { pipeline: { company: { tenantId } } } } },
      select: { toolName: true, error: true }, orderBy: { createdAt: "asc" },
    });
    return permissionOverText([{ toolCalls: rows.map(r => ({ name: r.toolName, error: r.error })) }]);
  } catch (err) {
    logger.warn({ runStepId, err }, "withheld connector tools: the refused calls of the step could not be read");
    return "";
  }
}

type Called = { toolCalls?: ReadonlyArray<{ name: string; error?: string | null }> };
/** What the step says about calls whose permission ended while it was working; "" when there was none. */
export function permissionOverText(turns: readonly Called[]): string {
  const names = [...new Set(turns.flatMap(t => t.toolCalls ?? []).filter(c => c.error?.includes(PERMISSION_OVER)).map(c => forPerson(c.name)))];
  return names.length === 0 ? "" : `The permission for these connector tools was not valid any more while the step was working, and a call to them was not sent: ${named(names)}.`;
}
