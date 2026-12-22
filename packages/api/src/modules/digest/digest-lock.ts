// SOH-09 b: the lock under which a digest's frequency and company cap are decided
// again, in the transaction that inserts the run. Design: digest-limit.md.
import type { Prisma } from "@prisma/client";
import { lockSchedule } from "../pipeline/schedule-policy";
import { digestPipelineIds } from "./digest-limit";

type Tx = Prisma.TransactionClient;
type Scope = { tenantId: string; companyId: string; pipelineId: string };

/** The company's lowest digest pipeline id; `null` = no digest, `false` = too many pipelines to read. */
async function anchorOf(tx: Tx, scope: Scope): Promise<string | null | false> {
  const ids = await digestPipelineIds(tx, scope);
  if (ids === false) return false;
  return ids.reduce<string | null>((low, id) => (low === null || id < low ? id : low), null);
}

/**
 * Serialize digest admissions of one company. The schedule lock covers one
 * pipeline, so every admission first takes the schedule lock of the same
 * pipeline: the company's lowest digest id. The caller then locks its own
 * pipeline (always the same order, so two digests cannot deadlock). Needs
 * READ COMMITTED: reads after the wait must see the winner's run.
 *
 * `false` (skip, fail closed): the digest set is unreadable, or changed while
 * this admission waited, so another one may hold a different lock.
 */
export async function lockCompanyDigests(tx: Tx, scope: Scope): Promise<boolean> {
  const anchor = await anchorOf(tx, scope);
  if (anchor === false) return false;
  if (anchor === null) return true;
  try {
    await lockSchedule(tx, { ...scope, pipelineId: anchor });
  } catch (err) {
    // The anchor pipeline was deleted while waiting.
    if ((err as { statusCode?: number }).statusCode === 404) return false;
    throw err;
  }
  return (await anchorOf(tx, scope)) === anchor;
}
