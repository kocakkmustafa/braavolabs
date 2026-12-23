/**
 * GOZ-10: what a bench score was measured with. The prompts and the judge's
 * scoring rules live here once, so the runner, the tenant evaluation and the
 * fingerprint can never disagree about them.
 *
 * `rubricHash` is stored on every run (bench_runs.rubric_hash). Two scores are
 * comparable only when it is equal: a changed question, rubric, maximum or
 * judge instruction is a different test, even under the same task ids.
 */
import { createHash } from "node:crypto";
import type { BenchTask } from "./suites";

export const candidateSystemPrompt = (role?: string): string =>
  "You are an autonomous AI agent running inside Braavolabs." +
  (role ? ` You are acting as the "${role}" agent role.` : "") +
  " Answer the user's question precisely. Keep responses focused and under 300 words.";

export const JUDGE_SYSTEM_PROMPT =
  "You are an impartial grader. Score the candidate's answer against the rubric on a 0..10 integer scale. " +
  "Respond as STRICT JSON: {\"score\": int, \"notes\": string}. " +
  "Penalise hallucination, missing required points, off-topic responses. " +
  "Award full marks only if every rubric criterion is satisfied.";

/** Characters of the candidate's answer the judge sees. */
export const JUDGED_ANSWER_CHARS = 4000;

export const judgeUserMessage = (rubric: string, answer: string): string =>
  `RUBRIC:\n${rubric}\n\nCANDIDATE'S ANSWER:\n${answer.slice(0, JUDGED_ANSWER_CHARS)}`;

/** The judge's JSON verdict, also when it is wrapped in prose; null when there is none. */
export function parseVerdict(content: string): { score?: number; notes?: string } | null {
  try {
    return JSON.parse(content.trim());
  } catch {
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

/** Hex SHA-256 of everything that decides a score; null when the stored tasks are unreadable. */
export function rubricHash(tasks: unknown, maxScorePerTask: number): string | null {
  if (!Array.isArray(tasks) || !tasks.length) return null;
  const rows: [string, string, string][] = [];
  for (const t of tasks as Partial<BenchTask>[]) {
    if (typeof t?.id !== "string" || typeof t.prompt !== "string" || typeof t.rubric !== "string") return null;
    rows.push([t.id, t.prompt, t.rubric]);
  }
  // The order of the tasks does not change a score.
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const canonical = JSON.stringify(["bench-rubric.v1", maxScorePerTask, candidateSystemPrompt(), JUDGE_SYSTEM_PROMPT, JUDGED_ANSWER_CHARS, rows]);
  return createHash("sha256").update(canonical).digest("hex");
}
