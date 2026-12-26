/**
 * BRA-240 PR-B — "beni bekleyenler" sayıları (yalnızca güncel üyelikler).
 *
 * Tek doğruluk kaynağı: zil, kenar çubuğu rozeti ve gelen kutusu şeridi aynı sayıyı bu uçtan okur.
 *  - approvals: PENDING onaylar. `GET /approvals?status=PENDING` ile AYNI kapsam (kiracı → şirket → ardışık düzen → koşu).
 *  - stuck: takılan/başarısız koşular (FAILED, PAUSED, bayat kalp atışlı RUNNING), son 24 saatte güncellenmiş.
 *    Kova tanımı `run/job-bucket-query.ts` `bucketWhere("stuck")` ile AYNI (yeniden tanımlanmaz); pencere gelen kutusu
 *    şeridindeki 24 saatle aynı (`STUCK_WINDOW_MS`, packages/ui lib/ux-inbox/waiting.ts).
 * Kapsam kiracıdan gelir (oturum); istekten hiçbir kimlik alınmaz. Salt-okur; yazma ve silme yok.
 */
import { memberCompany } from "../../lib/company-scope";
import { prisma } from "../../lib/db";
import { notAnchorRun } from "../run/anchor-run";
import { bucketWhere, jobStaleAfterMs } from "../run/job-bucket-query";

export const STUCK_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface WaitingCounts {
  approvals: number;
  stuck: number;
  /** Takılan sayısının penceresi (saat); istemci etiketi bununla yazar. */
  stuckWindowHours: number;
}

export async function countWaiting(actor: { tenantId: string; userId: string }, now: Date = new Date()): Promise<WaitingCounts> {
  const tenantScope = { pipeline: { company: memberCompany(actor) } };
  const [approvals, stuck] = await Promise.all([
    prisma.approval.count({
      where: { status: "PENDING", run: tenantScope },
    }),
    prisma.run.count({
      where: {
        AND: [
          tenantScope,
          notAnchorRun, // the run list leaves them out as well
          bucketWhere("stuck", now, jobStaleAfterMs()),
          { updatedAt: { gte: new Date(now.getTime() - STUCK_WINDOW_MS) } },
        ],
      },
    }),
  ]);
  return { approvals, stuck, stuckWindowHours: STUCK_WINDOW_MS / 3_600_000 };
}
