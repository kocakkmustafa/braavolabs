import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { AppError } from "../../middleware/error";
import { remoteExecKind, remoteStep, type RemoteInput } from "./remote-input";

// KOD-02: the stored work of a code job for the person's own computer (code-job.md). Pure. It only writes the one form of
// work a host carries out today, `computer.remote-exec`: a command in a container or on a server that the person named on
// that computer. It gives no authority: starting it still needs run-on-computer, and the command the phone's yes.

/** `{folder}`: the project folder there, always one bare word. Each runs what the project itself defines under that name; none starts a coding agent. */
export const codeJobTemplates = [
  { id: "npm-test", folder: "npm --prefix {folder} test", plain: "npm test" },
  { id: "npm-build", folder: "npm --prefix {folder} run build", plain: "npm run build" },
  { id: "make-test", folder: "make -C {folder} test", plain: "make test" },
  { id: "pytest", folder: "python3 -m pytest {folder}", plain: "python3 -m pytest" },
  { id: "git-status", folder: "git -C {folder} status --short --branch", plain: "git status --short --branch" },
] as const;
const ids = codeJobTemplates.map(({ id }) => id) as [string, ...string[]];

export const codeJobSchema = z.strictObject({
  companyId: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  remote: z.enum(["ssh", "docker"]),
  /** ssh: `[user@]host`; docker: the name of a running container. No option: `-p` and the like belong into the ssh form of a pipeline step. */
  target: z.string().max(300).regex(/^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/),
  template: z.enum(["own", ...ids]),
  folder: z.string().max(300).regex(/^[A-Za-z0-9_./][A-Za-z0-9_@%+:,./-]*$/).optional(),
  /** Only with the template "own": what runs there. */
  command: z.string().trim().min(1).max(3_600).optional(),
}).refine((job) => (job.template === "own") === (job.command !== undefined) && (job.template !== "own" || job.folder === undefined));
export type CodeJob = z.infer<typeof codeJobSchema>;

const unquoted = (text: string) => text.replace(/'([^']+)'|"([^"]+)"/g, (_all, one, two) => one ?? two);

/** The work in the exact form of the host, or a refusal: nothing is stored that the phone could not show and the computer would refuse. */
export function codeJobWork(job: CodeJob): RemoteInput {
  const template = codeJobTemplates.find(({ id }) => id === job.template);
  const inner = template ? (job.folder ? template.folder.replace("{folder}", () => job.folder!) : template.plain) : job.command!;
  const command = `${job.remote === "ssh" ? "ssh" : "docker exec"} ${job.target} ${inner}`;
  // The operation as the executor compares it: what the server's shell gets (ssh), or the whole command without its quotes (docker).
  const quoted = /^(?:'([^']+)'|"([^"$`\\]+)")$/.exec(inner);
  const operation = job.remote === "docker" ? unquoted(command) : quoted ? (quoted[1] ?? quoted[2])! : unquoted(inner);
  const work = remoteStep({ kind: remoteExecKind, remote: job.remote, target: job.target, operations: [operation], command });
  if (!work) throw new AppError(422, "This command cannot run on a computer: use plain words without redirects, pipes or variables.", undefined, "CODE_JOB_COMMAND");
  return work;
}

/** One step for a computer, started by hand only. */
export const codeJobPipeline = (job: CodeJob, work: RemoteInput, agentRole: string) => ({
  companyId: job.companyId, name: job.name, trigger: "MANUAL" as const, pipelineType: "SEQUENTIAL" as const,
  steps: [{ name: job.name, agentRole, order: 0, config: { executionHost: "computer", input: work } }] as unknown as Prisma.InputJsonValue,
});
