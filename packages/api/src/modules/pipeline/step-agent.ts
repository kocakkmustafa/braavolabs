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
