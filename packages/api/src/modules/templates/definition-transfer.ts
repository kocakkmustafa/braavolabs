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
  const items = Array.isArray(raw) ? raw : raw && typeof raw === "object" && "skills" in raw ? raw.skills : [raw];
  if (!Array.isArray(items) || !items.length || items.length > limit) throw invalid();
  return items.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        !["role", "name", "tools", "prompts", "content"].some(key => Object.hasOwn(item, key))) throw invalid();
    return definition(item, index);
  });
}
