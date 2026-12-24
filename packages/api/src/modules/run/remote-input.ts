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

// The words of a command, or null when a shell would have to interpret one: only bare words of harmless
// characters and plainly quoted ones. The same rules as the CLI's gate (remote-exec-authority.ts there), so
// that nobody is asked for a command their computer refuses anyway; both repositories test the same examples
// (__tests__/fixtures/remote-command.v1.json).
const bare = /^[A-Za-z0-9_@%+=:,./-]+$/;
function split(command: string): string[] | null {
  const out: string[] = [], word = /(?:'([^']+)'|"([^"$`\\]+)"|([A-Za-z0-9_@%+=:,./-]+))(?: +|$)/y;
  for (const text = command.trimStart(); word.lastIndex < text.length;) {
    const found = word.exec(text);
    if (!found) return null;
    out.push((found[1] ?? found[2] ?? found[3])!);
  }
  return out;
}
const spaced = (text: string) => text.trim().split(/ +/).join(" ");

/** Where a command runs and what it does there, in the words the executor compares; null: not a reviewable command. */
function commandParts(command: string): { remote: "ssh" | "docker"; target: string; operation: string; /** How the command's own text must begin: the phone finds the place there. */ named: string } | null {
  const words = split(command);
  if (!words) return null;
  if (words[0] === "docker") {
    // No option before the container or image, always a command after it, and every word one word.
    if ((words[1] !== "exec" && words[1] !== "run") || words.length < 4 || words[2]!.startsWith("-") ||
        words.some(w => w.includes(" ") || w.includes("docker.sock"))) return null;
    return { remote: "docker", target: words[2]!, operation: words.join(" "), named: `docker ${words[1]} ${words[2]} ` };
  }
  if (words[0] !== "ssh") return null;
  let i = 1;
  while (words[i]?.startsWith("-")) {
    if (["-T", "-q", "-4", "-6"].includes(words[i]!)) i += 1;
    else if (["-p", "-l"].includes(words[i]!)) i += 2;
    else return null;
  }
  const place = words.slice(1, i + 1), rest = words.slice(i + 1);
  if (i >= words.length || words[i]!.includes("=") || place.some(w => w.includes(" ")) || !rest.length || rest[0]!.startsWith("-")) return null;
  // ssh joins the words with spaces and the server's shell reads them again without these quotes: `rm "/a b"`
  // would remove `/a` and `b`. Quotes with a meaning may only enclose the whole remote command.
  if (rest.length > 1 && rest.some(w => !bare.test(w))) return null;
  const target = place.join(" ");
  return { remote: "ssh", target, operation: spaced(rest.join(" ")), named: `ssh ${target} ` };
}

export const remoteInputSchema = z.strictObject({
  kind: z.literal(remoteExecKind),
  remote: z.enum(["ssh", "docker"]),
  // ssh: the accepted flags and `[user@]host`; docker: the container (exec) or image (run).
  target: line(300),
  operations: z.array(line(4_000)).min(1).max(20),
  command: line(4_000),
}).refine(i => {
  // The target the phone shows on its own line is the one the command names.
  const parts = commandParts(i.command);
  return !!parts && parts.remote === i.remote && parts.target === i.target && i.operations.every(o => spaced(o)) &&
    i.operations.some(o => spaced(o) === parts.operation) && spaced(i.command).startsWith(parts.named);
});
export type RemoteInput = z.infer<typeof remoteInputSchema>;

/** Also the text of such an object, as a model's step hands it on: it is one, but never in the exact form. */
export function isRemoteExec(input: unknown): boolean {
  if (typeof input === "string") {
    if (!input.includes(remoteExecKind)) return false;
    try { input = JSON.parse(input); } catch { return false; }
  }
  return typeof input === "object" && input !== null && !Array.isArray(input) && (input as { kind?: unknown }).kind === remoteExecKind;
}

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
