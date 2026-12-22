import { tenantTx } from "../../lib/db";
import type { SkillInstallApprovalStore } from "./service";

// BRA-483 ENT-03 durable approval store over schema batch 3 (migration
// 20261221200000_skill_install_approvals). The runtime role never writes the
// table itself: both calls go through SECURITY DEFINER functions that repeat
// the identity checks, take every date from the database clock and write the
// activity_log row in the same transaction. A refusal is null or false.
//
// The tenant is bound by the caller's own request context (tenantTx), not
// from the row, so the definers compare two independent values: a row naming
// another tenant, or a path without a tenant, is refused.
export const prismaSkillInstallStore: SkillInstallApprovalStore = {
  issue: (row) =>
    tenantTx(async (tx) => {
      const [r] = await tx.$queryRaw<{ expires_at: Date | null }[]>`
        SELECT public.issue_skill_install_approval(${row.tenantId}, ${row.userId}, ${row.id}, ${row.decisionDigest},
          ${row.operation}, ${row.name}, ${row.version}, ${row.sha256}, ${row.ttlMs}::int) AS expires_at`;
      return r?.expires_at ? { expiresAt: r.expires_at } : null;
    }),

  // READ COMMITTED: a concurrent second spend waits on the row and then reads
  // false. A stricter level would raise 40001 instead of refusing.
  consume: (row) =>
    tenantTx(
      async (tx) => {
        const [r] = await tx.$queryRaw<{ consumed: boolean }[]>`
          SELECT public.consume_skill_install_approval(${row.tenantId}, ${row.userId}, ${row.id}, ${row.decisionDigest}) AS consumed`;
        return r?.consumed === true;
      },
      { isolationLevel: "ReadCommitted" },
    ),
};
