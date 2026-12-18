import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const goalQuery = z.object({
  goalId: z.string().regex(/^gl_[a-f0-9-]{36}$/),
  companyId: id,
  revision: digest,
  nonce: digest,
}).strict();

const record = goalQuery.omit({ nonce: true }).extend({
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
  const { goalId, companyId, revision, nonce } = query;
  const key = createHash("sha256").update(JSON.stringify([tenantId, userId, companyId, goalId])).digest("hex");
  try {
    const row = record.parse(JSON.parse(await read(`/run/braavolabs/goal-verification/${key}.json`)));
    const now = Date.now();
    if (row.tenantId !== tenantId || row.userId !== userId || row.goalId !== goalId ||
        row.companyId !== companyId || row.revision !== revision || row.verifierId === userId ||
        row.issuedAt > now || row.expiresAt <= now || row.expiresAt - row.issuedAt > 300_000) return null;
    return { ...row, nonce };
  } catch {
    return null;
  }
}
