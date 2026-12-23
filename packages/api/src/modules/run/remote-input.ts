import { z } from "zod";

// BRA-450 EK2-04: the step input of one ssh or docker command that the owner's
// own computer runs (executor-contract.md, "Remote command input"), and what
// the phone shows of it before the owner's yes. Pure: no database, no clock.
//
// Printable ASCII only. The executor accepts nothing else in a command, and so
// no hidden, reversed or line-ending character can make the phone show another
// command than the one that runs.
export const remoteExecKind = "computer.remote-exec";
export const commandReviewKind = "computer.command.v1";
const line = (max: number) => z.string().max(max).regex(/^[\x20-\x7e]+$/);
const words = (text: string) => text.trim().split(/ +/).join(" ");

export const remoteInputSchema = z.strictObject({
  kind: z.literal(remoteExecKind),
  remote: z.enum(["ssh", "docker"]),
  // ssh: the accepted flags and `[user@]host`; docker: the container (exec) or image (run).
  target: line(300),
  operations: z.array(line(4_000)).min(1).max(20),
  command: line(4_000),
}).refine(i => {
  // The target the phone shows on its own line is the one the command names.
  const command = words(i.command), target = words(i.target);
  return (i.remote === "ssh" ? [`ssh ${target} `] : [`docker exec ${target} `, `docker run ${target} `]).some(start => command.startsWith(start));
});
export type RemoteInput = z.infer<typeof remoteInputSchema>;

export const isRemoteExec = (input: unknown) => typeof input === "object" && input !== null && !Array.isArray(input) &&
  (input as { kind?: unknown }).kind === remoteExecKind;

/** The command of a step in the exact form; null for anything else. */
export function remoteStep(input: unknown): RemoteInput | null {
  const parsed = remoteInputSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

/** Whether nobody can be asked for this command: another form, or no grant to show it in. */
export const remoteRefused = (input: unknown) => process.env.EXECUTION_GRANTS !== "true" || !remoteStep(input);

export const commandReviewSchema = z.strictObject({
  kind: z.literal(commandReviewKind),
  remote: z.enum(["ssh", "docker"]),
  target: line(300),
  command: line(4_000),
});
export type CommandReview = z.infer<typeof commandReviewSchema>;

export const commandReview = ({ remote, target, command }: RemoteInput): CommandReview => ({ kind: commandReviewKind, remote, target, command });

/** The stored review says exactly what this step runs, and where. */
export function commandShows(input: unknown, stored: unknown): boolean {
  const step = remoteStep(input), parsed = commandReviewSchema.safeParse(stored);
  return !!step && parsed.success && (["remote", "target", "command"] as const).every(key => step[key] === parsed.data[key]);
}
