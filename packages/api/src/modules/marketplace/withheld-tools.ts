// MCP_RUN_AUTHORITY: a step gets a connector tool only under a permission of the person who started its run
// (tool-authority.ts). This module gives nothing and decides nothing: it says which tools of the agent the step went
// without, and why, to the agent, to the person who reads the run, and for a run nobody started to the people of its
// company. The reasons are read after the decision, so a reason that cannot be read never opens a tool.
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import type { ToolDefinition } from "../agent/registry";
import { parseConnectorToolName } from "./dynamic-tools";

export type WithheldReason = "switched_off" | "no_person" | "begun_before" | "starter_changed" | "repeated_step" |
  "signed_in_connector" | "no_permission" | "unreadable";

const WHY: Record<WithheldReason, string> = {
  switched_off: "The permissions for connector tools were switched off after this run began.",
  no_person: "This run was started without a person, by a schedule or another program, and connector tools are given only to a run that a person starts.",
  begun_before: "This run began before permissions for connector tools were in use. Only a run that a person starts from now on can get them.",
  starter_changed: "The run was handed to somebody else, and the permission belongs to the person who started it.",
  repeated_step: "A single step that is run again after its run ended gets no connector tools.",
  signed_in_connector: "The connector is signed in with an account (OAuth), and such a connector is not given to a run at the moment.",
  no_permission: "The person who started the run has no valid permission for them: none was given, it is over, or a rule forbids it.",
  unreadable: "Why could not be read.",
};

/** A call whose permission ended while the step was working. The agent gets it as the answer of the tool, the person in the step. */
export const PERMISSION_OVER = "the permission to use this connector tool is over, so it was not called; it needs a new run that a person starts";

export type WithheldRun = {
  id: string; trigger: string | null; status: string; ownerUserId: string | null; mcpActor: { userId: string } | null;
};

/** What holds for every tool of the run; null when it depends on the tool. */
export function runReason(run: WithheldRun, on = process.env.MCP_RUN_AUTHORITY === "true"): WithheldReason | null {
  if (!on) return "switched_off";
  if (run.trigger !== "manual") return "no_person";
  if (!run.mcpActor) return run.ownerUserId ? "begun_before" : "no_person";
  if (run.mcpActor.userId !== run.ownerUserId) return "starter_changed";
  return run.status === "RUNNING" ? null : "repeated_step";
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

export type Withheld = { reason: WithheldReason; names: string[] };
export type WithheldNote = { agent: string; person: string };

export function withheldNote(groups: readonly Withheld[], resumed: boolean): WithheldNote {
  const all = groups.flatMap(g => g.names);
  const start = resumed ? "When this step went on, it had to do without these connector tools" : "This step had to do without these connector tools";
  return {
    person: groups.map(g => `${start}: ${named(g.names.map(forPerson))}. ${WHY[g.reason]}`).join(" "),
    agent: `Connector tools that are NOT available to you in this step: ${named(all.map(safe))}. ` +
      "Do not call them and never write as if they had been used. If the task needs one of them, do the part you can do without it and say plainly in your answer what was not done.",
  };
}

type Message = { role: string; content?: unknown };
/** The note for a step that goes on with messages it already has. Said once. */
export function withNote<M extends Message>(messages: M[], note: string): M[] {
  if (messages.some(m => typeof m.content === "string" && m.content.includes(note))) return messages;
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
    const installs = await prisma.tenantConnector.findMany({
      where: { tenantId, connector: { authMethod: "OAUTH2", slug: { in: names.flatMap(n => parseConnectorToolName(n)?.slug ?? []) } } },
      select: { id: true, profile: true, connector: { select: { slug: true } } },
    });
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

/** Says what this step goes without; null when it has everything its agent lists. Never throws. */
export async function tellWithheld(step: WithheldStep, listed: readonly ToolDefinition[], given: readonly ToolDefinition[]): Promise<WithheldNote | null> {
  const has = new Set(given.map(t => t.name));
  const names = listed.map(t => t.name).filter(name => !has.has(name));
  if (names.length === 0) return null;
  const { tenantId, run } = step;
  const groups = await groupsOf(run, tenantId, names);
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
    await notifyConnectorsWithheld({ tenantId, companyId: step.companyId, pipelineId: step.pipelineId, runId: run.id });
  }
  return note;
}

type Called = { toolCalls?: ReadonlyArray<{ name: string; error?: string | null }> };
/** What the step says about calls whose permission ended while it was working; "" when there was none. */
export function permissionOverText(turns: readonly Called[]): string {
  const names = [...new Set(turns.flatMap(t => t.toolCalls ?? []).filter(c => c.error?.includes(PERMISSION_OVER)).map(c => forPerson(c.name)))];
  return names.length === 0 ? "" : `The permission for these connector tools ended while the step was working, and a call to them was not sent: ${named(names)}.`;
}
