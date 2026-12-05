/**
 * Referral credit for a brand-new sign-up (register + Google first sign-in), BRA-224.
 *
 * Before: both call sites read the referral, saw status PENDING, then ran an UNCONDITIONAL
 * `referral.update` and credited both tenants. Two sign-ups (or a sign-up and POST
 * /referral/redeem) racing on one code both passed the PENDING check and both credited, so the
 * referrer got the +5 twice.
 *
 * Now: the claim is one compare-and-swap, `updateMany where { id, status: "PENDING" }`. Only the
 * caller whose update changed a row (count === 1) credits anything; every other caller returns
 * false and writes nothing. The rest (amounts, metric, period handling, the activity log) is
 * exactly what the call sites did before; the caller still owns the try/catch (a referral error
 * never fails registration) and the period boundaries (register is UTC-anchored, Google is local).
 */
import { prisma } from "../../lib/db";

export async function applySignupReferral(args: {
  code: string;
  newTenantId: string;
  periodStart: Date;
  periodEnd: Date;
  /** register logs `referral.signup` for the referrer; the Google path never did. */
  logSignup: boolean;
}): Promise<boolean> {
  const { code, newTenantId, periodStart, periodEnd, logSignup } = args;
  const referral = await prisma.referral.findUnique({ where: { referralCode: code } });
  if (!referral || referral.status !== "PENDING") return false;

  const claim = await prisma.referral.updateMany({
    where: { id: referral.id, status: "PENDING" },
    data: {
      referredTenantId: newTenantId,
      status: "CONVERTED",
      convertedAt: new Date(),
      rewardType: "extra_runs",
      rewardApplied: true,
    },
  });
  if (claim.count !== 1) return false; // somebody else claimed the code first: no credit

  // Bonus runs for both
  for (const tid of [referral.referrerTenantId, newTenantId]) {
    await prisma.usageMeter.upsert({
      where: { tenantId_metric_periodStart: { tenantId: tid, metric: "bonus_runs", periodStart } },
      update: { value: { increment: 5 } },
      create: { tenantId: tid, metric: "bonus_runs", value: 5, periodStart, periodEnd },
    });
  }

  if (logSignup) {
    await prisma.activityLog.create({
      data: {
        tenantId: referral.referrerTenantId,
        actor: "system",
        action: "referral.signup",
        resource: "referral",
        resourceId: referral.id,
        details: { referredTenantId: newTenantId },
      },
    });
  }
  return true;
}
