/** What a person wrote to a run, as the model reads it in its messages. */
export interface Steer { kind: string; content: string; targetAgentId?: string | null }

export const steerText = (m: Steer): string => m.kind === "INPUT"
  ? `[Human-in-the-loop answer]: ${m.content}`
  : `[Operator steering${m.targetAgentId ? ` for agent ${m.targetAgentId}` : ""}]: ${m.content}`;

type Turns = { role: string; content: unknown }[];

/** How often these turns hold exactly this message: a longer one that begins with the same words is another one. */
export function timesInTurns(messages: Turns, steer: Steer): number {
  const text = steerText(steer);
  let times = 0;
  for (const m of messages) {
    if (m.role !== "user" || typeof m.content !== "string") continue;
    for (let at = m.content.indexOf(text); at >= 0; at = m.content.indexOf(text, at + 1)) {
      const rest = m.content.slice(at + text.length);
      if (rest === "" || rest.startsWith("\n\n")) times++;
    }
  }
  return times;
}

export const inTurns = (messages: Turns, steer: Steer): boolean => timesInTurns(messages, steer) > 0;
