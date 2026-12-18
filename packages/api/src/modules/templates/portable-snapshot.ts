import * as cron from "node-cron";
import { z } from "zod";
import { AppError } from "../../middleware/error";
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

const text = z.string().transform(value => unsafeTemplateText(value) ? "[redacted]" : value);
const identifier = z.string().min(1).max(256).regex(/^[a-zA-Z0-9_.:/-]+$/).refine(value => !unsafeTemplateText(value));

// Project only known definition fields. Opaque connector config, arbitrary
// nested JSON, memory, bindings and execution state must never travel.
// Reject ambiguous gate values instead of dropping an approval requirement.
const step = z.object({
  name: text,
  agentRole: text,
  order: z.number(),
  config: z.object({
    needsApproval: z.boolean().optional(),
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
const tool = z.union([identifier, z.object({
  name: identifier.optional(), connector: identifier.optional(), scopes: z.array(identifier).optional(),
})]);

const definition = z.object({
  name: text,
  description: text.nullable(),
  primitives: z.unknown().transform(portablePrimitives),
  agents: z.array(z.object({
    handle: identifier, name: text, role: text, systemPrompt: text, model: identifier,
    maxTokens: z.number().int().positive(), tools: z.array(tool).nullish().transform(v => v ?? []),
  })),
  pipelines: z.array(z.object({
    name: text, description: text.nullish().transform(v => v ?? undefined),
    trigger: z.enum(["MANUAL", "SCHEDULED", "WEBHOOK", "EVENT"]),
    schedule: z.string().refine(portableSchedule).nullish(),
    pipelineType: z.enum(["SEQUENTIAL", "HIERARCHICAL"]),
    managerAgentHandle: identifier.optional(),
    maxDelegationDepth: z.number().int().min(0).max(10),
    steps: z.array(step),
  })),
});

export function portableSnapshot(raw: unknown): CompanyTemplateSnapshot {
  const parsed = definition.safeParse(raw);
  if (!parsed.success) throw new AppError(400, "Invalid template definition");
  const { agents, pipelines, ...company } = parsed.data;
  const handles = new Set(agents.map(a => a.handle));
  if (handles.size !== agents.length || pipelines.some(p =>
    (p.pipelineType === "HIERARCHICAL" || p.managerAgentHandle) && !handles.has(p.managerAgentHandle ?? ""))) {
    throw new AppError(400, "Invalid template agent reference");
  }
  return { ...company, agents, pipelines: pipelines.map(p => ({
    ...p, schedule: p.trigger === "SCHEDULED" ? p.schedule ?? undefined : undefined, config: {},
  })), memorySeeds: [] };
}
