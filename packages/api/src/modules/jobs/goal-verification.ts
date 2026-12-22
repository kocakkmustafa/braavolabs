import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
/** EK2-02 d: v2 binds the budget posture. A v1 request or record is refused, never upgraded. */
const binding = {
  version: z.literal("goal-verification.v2"),
  goalId: z.string().regex(/^gl_[a-f0-9-]{36}$/),
  companyId: id,
  revision: digest,
};
export const goalQuery = z.object({
  ...binding,
  nonce: digest,
  /** The exact text the reviewer's hash covers. Its content is checked in goal-budget-check.ts. */
  budgetPosture: z.string().min(2).max(65_536),
}).strict();

const record = z.object({
  ...binding, budgetSha256: digest,
  tenantId: id, userId: id, verifierId: id, evidenceSha256: digest,
  verdict: z.literal("pass"),
  issuedAt: z.number().int().safe().positive(),
  expiresAt: z.number().int().safe().positive(),
}).strict();

// Trust boundary: a separate verifier alone publishes to this read-only
// mount. One current record per goal (NOT per revision). No API write path.
export async function lookupGoal(
  auth: { tenantId: string; userId: string },
  query: z.infer<typeof goalQuery>,
  read = (path: string) => readFile(path, "utf8"),
) {
  const { tenantId, userId } = auth;
  const { goalId, companyId, revision, nonce, budgetPosture } = query;
  const key = createHash("sha256").update(JSON.stringify([tenantId, userId, companyId, goalId])).digest("hex");
  try {
    const row = record.parse(JSON.parse(await read(`/run/braavolabs/goal-verification/${key}.json`)));
    const now = Date.now();
    if (row.tenantId !== tenantId || row.userId !== userId || row.goalId !== goalId ||
        row.companyId !== companyId || row.revision !== revision || row.verifierId === userId ||
        row.budgetSha256 !== createHash("sha256").update(budgetPosture).digest("hex") ||
        row.issuedAt > now || row.expiresAt <= now || row.expiresAt - row.issuedAt > 300_000) return null;
    return { ...row, nonce };
  } catch {
    return null;
  }
}

/** The posture as data, or null when it is no JSON object naming a company. Everything else is checked by budgetRefusal. */
export function readPosture(text: string): { companyId: string } | null {
  try {
    const value = JSON.parse(text) as { companyId?: unknown } | null;
    return value && typeof value === "object" && typeof value.companyId === "string" ? value as { companyId: string } : null;
  } catch {
    return null;
  }
}
