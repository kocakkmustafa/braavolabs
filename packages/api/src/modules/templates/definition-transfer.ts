// ENT-13. A file from a different tenant is data, never a tool grant.
// Only labels from the public starter vocabulary cross this boundary.
// A custom role gets a stable position instead of a guessed-safe name.
import { z } from "zod";
import { AppError } from "../../middleware/error";
import { SAFE_TOOL_SET, STARTER_TEMPLATES } from "../starter/starter-templates";

const roles = new Set(STARTER_TEMPLATES.flatMap(t => t.agents.map(agent => agent.role)));
const source = z.object({
  role: z.string().optional(),
  tools: z.array(z.unknown()).max(256).optional(),
});
const invalid = () => new AppError(400, "Invalid definition package");
const limit = 256;

function definition(value: unknown, index: number) {
  const parsed = source.safeParse(value);
  if (!parsed.success) throw invalid();
  const { role, tools = [] } = parsed.data;
  const names = new Set<string>();
  for (const tool of tools) {
    const name = typeof tool === "string" ? tool : z.object({ name: z.string() }).safeParse(tool).data?.name;
    if (name && SAFE_TOOL_SET.has(name)) names.add(name);
  }
  return {
    name: "Agent-" + (index + 1),
    role: role && roles.has(role) ? role : "role-" + (index + 1),
    tools: [...names].sort(),
    setupRequired: true,
  };
}

export function shareDefinitions(agents: readonly unknown[]) {
  if (agents.length > limit) throw invalid();
  const skills = agents.map(definition).map(d => ({
    ...d,
    fileName: d.name.toLowerCase() + ".md",
    description: "Draft for " + d.role,
    content: [
      "# " + d.name, "Role: " + d.role, "Requested tools: " + (d.tools.join(", ") || "none"),
      "Draft only. Instructions and tool permissions require local review.",
    ].join("\n\n"),
  }));
  return {
    companyName: "Draft",
    skills,
    claudeMd: ["# Draft", ...skills.map(skill => skill.content)].join("\n\n"),
  };
}

// Read the existing /skills and /bundle shapes, individual skills, and
// OpenClaw / NemoClaw manifests. Never carry a file, prompt, or source name
// into the destination, including any preview or a legacy originalPayload.
export function readDefinitions(raw: unknown) {
  let items: unknown = Array.isArray(raw) ? raw : [raw];
  if (raw && typeof raw === "object") {
    if ("skills" in raw) items = raw.skills;
    else if ("agents" in raw) items = raw.agents;
  }
  if (!Array.isArray(items) || items.length > limit + 1) throw invalid();
  // Older bundles appended this aggregate after the actual skills.
  const entries = items.filter(item => item?.fileName !== "orchestrator.md" ||
    typeof item.description !== "string" || !item.description.startsWith("Master orchestrator for "));
  if (!entries.length || entries.length > limit) throw invalid();
  return entries.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        !["role", "name", "tools", "prompts", "content"].some(key => Object.hasOwn(item, key))) throw invalid();
    if ("content" in item && typeof item.content === "string" && !("role" in item) && !("tools" in item)) {
      return definition(legacyLabels(item.content), index);
    }
    return definition(item, index);
  });
}

// Legacy skill Markdown may also contain arbitrary private prose. Recognize
// only the old section layout. Even these labels pass the finite allowlist.
function legacyLabels(content: string) {
  const text = content.replace(/\r\n/g, "\n");
  const role = /^## Role\n([a-z_]{1,64})$/m.exec(text)?.[1];
  const section = text.split(/^## Available Tools\n/m, 2)[1]?.split(/^## /m, 1)[0] ?? "";
  const tools = Array.from(section.matchAll(/^- `([a-z_]{1,64})`$/gm), m => m[1]);
  return { role, tools };
}

// Markdown is never interpreted as instructions. Recover only the structural
// labels printed by the exporter. Older files have no trusted role metadata.
function fromMarkdown(payload: string) {
  const rows: unknown[] = [];
  const blocks = payload.replace(/\r\n/g, "\n").split(/^# Agent-\d+$/m);
  if (blocks.length > limit + 1) throw invalid();
  for (const block of blocks.slice(1)) {
    const role = /^Role: ([a-z_]{1,64})$/m.exec(block)?.[1];
    const tools = /^Requested tools: ([a-z_, ]{1,4096})$/m.exec(block)?.[1].split(", ");
    rows.push({ role, tools });
  }
  if (!rows.length && payload.trim() === "# Draft") throw invalid();
  return readDefinitions(rows.length ? rows : [{ content: payload }]);
}

function isDefinition(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  // MCP server descriptions use a prompts array, distinct from a skill's
  // {system,user} prompt templates. Never reinterpret that inventory.
  return ("fileName" in value && "content" in value) || "systemPrompt" in value ||
    ("prompts" in value && !!value.prompts && typeof value.prompts === "object" && !Array.isArray(value.prompts)) ||
    ("role" in value && "tools" in value);
}

export function definitionDraft(sourceType: string, payload: string) {
  const markdown = sourceType === "claude-code-routine" || sourceType === "claude-automation";
  const manifest = sourceType === "openclaw" || sourceType === "nemoclaw";
  let parsed: unknown;
  try { parsed = JSON.parse(payload); } catch {
    if (manifest) throw invalid();
    if (!markdown) return null;
  }
  // The format selector is untrusted. Even a package labelled n8n can
  // be a Braavo bundle. Its extra nodes must never reach an adapter.
  const packaged = parsed && typeof parsed === "object" &&
    ("skills" in parsed || "agents" in parsed || "claudeMd" in parsed ||
      isDefinition(parsed) || (Array.isArray(parsed) && parsed.some(isDefinition)));
  if (!manifest && !markdown && !packaged) return null;
  const definitions = markdown && !packaged ? fromMarkdown(payload) : readDefinitions(parsed);

  // enabled=false only disables scheduled triggers. The manual run guard
  // also requires zero steps. No executable agent, trigger or settings.
  return {
    name: "Imported definitions",
    enabled: false,
    trigger: "MANUAL" as const,
    steps: [],
    config: { importedFrom: sourceType, definitions, setupRequired: true },
  };
}
