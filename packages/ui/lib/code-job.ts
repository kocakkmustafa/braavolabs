/** KOD-02: a code job for the person's own computer, as the form writes it. The server decides (api modules/run/code-job.ts). */
export interface CodeJobTemplate { id: string; folder: string; plain: string }
export interface CodeJobBody { companyId: string; name: string; remote: "ssh" | "docker"; target: string; template: string; folder?: string; command?: string }

export const OWN = "own";
// The same forms as the server's.
export const TARGET = /^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/;
export const FOLDER = /^[A-Za-z0-9_./][A-Za-z0-9_@%+:,./-]*$/;

/** The command as the server will store it; null while something is missing. Without a template: the person's own command. */
export function codeJobCommand({ remote, target, template, folder, command }: {
  remote: "ssh" | "docker"; target: string; template: CodeJobTemplate | undefined; folder: string; command: string;
}): string | null {
  const inner = template ? (folder ? template.folder.replace("{folder}", () => folder) : template.plain) : command.trim();
  return target && inner ? `${remote === "ssh" ? "ssh" : "docker exec"} ${target} ${inner}` : null;
}

/** The text (app.pipelines.codeJob) for a refusal of the server that the person can repair, else null. */
export function codeJobFailureKey(error: unknown): string | null {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (code === "CODE_JOB_COMMAND") return "commandBad";
  return code === "CODE_JOB_AGENT" ? "noAgent" : null;
}
