import { isSecretLike } from "../company/model-mode-settings";
import { z } from "zod";
import type { ModelSelection } from "../../services/multi-model";

// Agent composer role syntax, not a user permission or a prompt.
export const profileFields = {
  role: z
    .string()
    .min(1)
    .max(40)
    .regex(/^[a-z][a-z0-9_]*$/)
    .refine((value) => !isSecretLike(value))
    .optional(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
};
const scoredTask = z.object({
  ...profileFields,
  taskId: z.string().trim().min(1),
  score: z.number().int().nonnegative(),
});
export type BenchSelection = ModelSelection & { role?: string };

export function profileKey(c: { provider: string; model: string; role?: string | null; reasoningEffort?: string | null }) {
  return JSON.stringify([c.provider, c.model, c.role ?? null, c.reasoningEffort ?? null]);
}

// Public history: never infer dimensions from notes, prompts or model names.
// A dimension is attributable only when every task records the same value.
export function recordedProfile(scores: unknown, maxScore: number) {
  const missing = { role: null, reasoningEffort: null };
  if (!Array.isArray(scores) || !scores.length) return missing;
  const parsed = z.array(scoredTask).safeParse(scores);
  if (!parsed.success || !Number.isFinite(maxScore)) return missing;
  const tasks = parsed.data;
  if (tasks.some((row) => row.score > maxScore) || new Set(tasks.map((row) => row.taskId)).size !== tasks.length) return missing;
  const first = tasks[0];
  return {
    role: first?.role && tasks.every((t) => t?.role === first.role) ? first.role : null,
    reasoningEffort:
      first?.reasoningEffort && tasks.every((t) => t?.reasoningEffort === first.reasoningEffort) ? first.reasoningEffort : null,
  };
}

const judgedTask = z.object({ judgeProvider: z.string().min(1), judgeModel: z.string().min(1) });

/** GOZ-10: the judge every task records, or null when any task lacks one or
 * tasks disagree (older rows carry no judge and stay unattributed). */
export function recordedJudge(scores: unknown): string | null {
  if (!Array.isArray(scores) || !scores.length) return null;
  const parsed = z.array(judgedTask).safeParse(scores);
  if (!parsed.success) return null;
  const keys = new Set(parsed.data.map((t) => JSON.stringify([t.judgeProvider, t.judgeModel])));
  return keys.size === 1 ? [...keys][0] : null;
}
