import * as cron from "node-cron";
import { z } from "zod";
import { CONNECTOR_TOOL_NAME_PATTERN } from "../agent/tool-policy-config";
import { AppError } from "../../middleware/error";
import { isApproveBeforeStep, isMilestoneStep } from "../pipeline/milestone-evidence";
import { JobBudgetSchema, type JobBudget } from "../run/job-budget";
import { pilotScenarioSnapshot } from "../template-pilot/pilot-scenario";
import { unsafeTemplateText } from "./micro-app-manifest";
import type { CompanyTemplateSnapshot } from "./templates.service";

export const primitiveEnum = z.enum([
  "ACQUISITION", "SALES", "DELIVERY", "CONTENT", "OPERATIONS",
  "FINANCE", "ANALYTICS", "MEMORY", "GOVERNANCE",
]);

export function portablePrimitives(value: unknown) {
  return Array.isArray(value) ? value.filter(item =>
    typeof item === "string" && primitiveEnum.safeParse(item.toUpperCase()).success) : [];
}

// Descriptions and instructions have no trusted public/private boundary, even
// in legacy snapshots. Retain only short structural labels. Reject ambiguous
// labels instead of collapsing distinct roles or step names to one placeholder.
const safeLabel = (value: string) => !unsafeTemplateText(value) &&
  !/(secret|password|passwd|credential|bearer|api[-_ ]?key|private[-_ ]?key|cookie|(?:^|[ ._-])token(?:$|[ ._-])|c[a-z0-9]{24}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})/i.test(value);
const role = z.string().max(64).regex(/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.-]*$/u).refine(safeLabel);

// The built-in starter ships public localized display strings. For other
// definitions, keep identifier labels only. Never guess which prose is safe.
const starter = pilotScenarioSnapshot();
const publicNames = new Set([
  starter.name, ...starter.agents.map(a => a.name),
  ...starter.pipelines.flatMap(p => [p.name, ...(p.steps as { name: string }[]).map(s => s.name)]),
]);
const display = z.union([role, z.string().refine(value => publicNames.has(value))]);
const name = z.string().transform(value => display.safeParse(value).success ? value : undefined);
const reference = z.string().min(1).max(256).regex(/^[a-zA-Z0-9_.:/-]+$/);
const identifier = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/).refine(safeLabel);
const model = z.string().max(128).regex(/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)?(?::[\w.-]+)?$/).refine(safeLabel);

// Project only known definition fields. Opaque connector config, arbitrary
// nested JSON, memory, bindings and execution state must never travel.
// Reject ambiguous gate values instead of dropping an approval requirement.
// AJS-09: the gates of a stage travel as the runner reads them (pipeline/milestone-evidence.md): an odd stored value is
// written as true or false. Nothing is refused, so a company with one is exported as before, also with the switch off.
const gate = (set: (config: unknown) => boolean, key: "approveBefore" | "milestone") =>
  z.unknown().transform(value => value === undefined ? undefined : set({ [key]: value })).optional();
const step = z.object({
  name: z.union([display, z.string().regex(/^(manager:dispatch|delegate:[a-z0-9_.-]+)$/i).max(120).refine(safeLabel)]),
  agentRole: role,
  order: z.number(),
  config: z.object({
    needsApproval: z.boolean().optional(),
    approveBefore: gate(isApproveBeforeStep, "approveBefore"),
    milestone: gate(isMilestoneStep, "milestone"),
    risk: z.string().trim().toLowerCase().pipe(z.enum(["low", "medium", "high"])).optional(),
  }).nullish(),
});

// node-cron may accept trailing fields or numeric prefixes. Require the
// entire expression to be made of cron tokens before handing it to the parser.
function portableSchedule(value: string): boolean {
  if (value.length > 160 || unsafeTemplateText(value)) return false;
  const fields = value.trim().split(/ +/);
  if (fields.length !== 5 && fields.length !== 6) return false;
  const month = /^(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|jun(e)?|jul(y)?|aug(ust)?|sep(tember)?|oct(ober)?|nov(ember)?|dec(ember)?)$/i;
  const day = /^(sun(day)?|mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?)$/i;
  return fields.every((field, index) => field.split(",").every(part => {
    const [range, step, extra] = part.split("/");
    if (extra !== undefined || (step !== undefined && !/^[1-9]\d?$/.test(step))) return false;
    if (range === "*") return true;
    const bounds = range.split("-");
    return bounds.length <= 2 && bounds.every(token => /^\d{1,2}$/.test(token) ||
      (index === fields.length - 2 && month.test(token)) ||
      (index === fields.length - 1 && day.test(token)));
  })) && cron.validate(value);
}

// The micro-app exporter also understands connector requests. Keep labels
// only. The existing tool policy still validates every publish/install.
// Dynamic MCP names resolve against a tenant's own enabled servers. Never
// grant a same-named tool in the destination or expose a source server ID.
const scope = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,63}$/i).refine(safeLabel);
const tool = z.union([z.string().regex(CONNECTOR_TOOL_NAME_PATTERN), identifier, z.object({
  name: identifier.refine(v => !CONNECTOR_TOOL_NAME_PATTERN.test(v)).optional(), connector: identifier.optional(), scopes: z.array(scope).optional(),
})]);

// EK1-08: the one setting of a pipeline that travels is a playbook's replay limit. Everything else in config is dropped,
// but a limit that cannot be read refuses the file: dropping it would turn the playbook into an unlimited job.
const pipelineConfig = z.unknown().transform((config, ctx): { playbookCap?: JobBudget } => {
  if (!config || typeof config !== "object" || !Object.hasOwn(config, "playbookCap")) return {};
  const cap = JobBudgetSchema.safeParse((config as Record<string, unknown>).playbookCap);
  if (cap.success) return { playbookCap: cap.data };
  ctx.addIssue({ code: "custom", message: "Invalid playbook limit" });
  return z.NEVER;
});

// Unmarked snapshots predate versioning. Upgrade without mutating storage.
const definition = z.object({
  schemaVersion: z.literal(1).default(1),
  name,
  description: z.string().nullable().transform(v => v === starter.description ? v : null),
  primitives: z.unknown().transform(portablePrimitives),
  agents: z.array(z.object({
    handle: reference, name, role,
    systemPrompt: z.string().transform(() => "[redacted]"), model,
    maxTokens: z.number().int().positive(), tools: z.array(tool).nullish().transform(v =>
      (v ?? []).filter(t => typeof t !== "string" || !CONNECTOR_TOOL_NAME_PATTERN.test(t))),
  })),
  pipelines: z.array(z.object({
    name,
    description: z.string().nullish().transform(v =>
      v && starter.pipelines.some(p => p.description === v) ? v : undefined),
    trigger: z.enum(["MANUAL", "SCHEDULED", "WEBHOOK", "EVENT"]),
    schedule: z.string().refine(portableSchedule).nullish(),
    pipelineType: z.enum(["SEQUENTIAL", "HIERARCHICAL"]),
    managerAgentHandle: reference.optional(),
    maxDelegationDepth: z.number().int().min(0).max(10),
    steps: z.array(step),
    config: pipelineConfig,
  }).refine(p => !p.config?.playbookCap || p.trigger === "MANUAL")),
});

export function portableSnapshot(raw: unknown): CompanyTemplateSnapshot & { schemaVersion: 1 } {
  const parsed = definition.safeParse(raw);
  if (!parsed.success) throw new AppError(400, "Invalid template definition");
  const { agents, pipelines, ...company } = parsed.data;
  const handles = new Map(agents.map((a, i) => [a.handle, `agent-${i + 1}`]));
  if (handles.size !== agents.length || pipelines.some(p =>
    (p.pipelineType === "HIERARCHICAL" || p.managerAgentHandle) && !handles.has(p.managerAgentHandle ?? ""))) {
    throw new AppError(400, "Invalid template agent reference");
  }
  // Match the executor's role prefix and name fallback against the installed labels.
  const portableAgents = agents.map((a, i) => ({ ...a, name: a.name ?? `Agent-${i + 1}`, handle: handles.get(a.handle)! }));
  const labels = portableAgents.map(a => ({ role: a.role.toLowerCase(), name: a.name.toLowerCase() }));
  for (const pipeline of pipelines) {
    for (const { agentRole } of pipeline.steps) {
      const target = agentRole.toLowerCase();
      if (!labels.some(a => a.role.startsWith(target) || target.includes(a.name))) {
        throw new AppError(400, "Invalid template agent reference");
      }
    }
  }
  return { ...company, name: company.name ?? "Company",
    agents: portableAgents,
    pipelines: pipelines.map(({ config, ...p }, i) => ({
      ...p, name: p.name ?? `Pipeline-${i + 1}`,
      managerAgentHandle: p.managerAgentHandle ? handles.get(p.managerAgentHandle) : undefined,
      schedule: p.trigger === "SCHEDULED" ? p.schedule ?? undefined : undefined, config: config ?? {},
    })), memorySeeds: [],
  };
}
