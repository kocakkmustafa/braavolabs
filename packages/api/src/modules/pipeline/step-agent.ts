import type { Prisma } from "@prisma/client";

/**
 * The agent a step names. An exact role or name comes first: an imported pipeline makes agents with
 * exact roles, and the loose matches below would let a short older name ("op", "ai") in the same
 * company take its step. They stay for steps that were written before that rule.
 */
export function stepAgent<A extends { role: string; name: string }>(agents: A[], agentRole: string): A | undefined {
  const roleLower = agentRole.toLowerCase();
  return agents.find((a) => a.role === agentRole || a.name === agentRole) ??
    agents.find((a) => a.name.toLowerCase() === roleLower) ??
    agents.find(
      (a) =>
        a.role.toLowerCase().startsWith(roleLower) ||
        roleLower.includes(a.name.toLowerCase()),
    );
}

// Everything of an agent that another member can change and that decides what it does in a step.
export const agentFields = { id: true, name: true, role: true, systemPrompt: true, tools: true, model: true, maxTokens: true,
  autonomy: true, modelMode: true, modelModeConfig: true, reasoningEffort: true } as const satisfies Prisma.AgentSelect;
export type StepAgent = Prisma.AgentGetPayload<{ select: typeof agentFields }>;
// The name of the company stands in the step's prompt as trusted text, and any member can change it.
export type Team = { name: string; agents: StepAgent[] };
/** The company and the agents a step of it can name, in the caller's tenant transaction. */
export const teamOf = async (tx: Prisma.TransactionClient, tenantId: string, companyId: string): Promise<Team> =>
  await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { name: true, agents: { select: agentFields, orderBy: { id: "asc" } } } })
    ?? { name: "", agents: [] };
