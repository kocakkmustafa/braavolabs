import { prisma } from "./db";
import { logger } from "./logger";

/**
 * Who is a platform administrator: one check for every place that asks (marketplace, skills,
 * templates, benchmark, operations, account closure). The account's address is in
 * MARKETPLACE_ADMIN_EMAILS and is verified; both are read from the database at the time of the
 * request, never from the token. No list, no account or an unreadable one: nobody.
 */
export function isPlatformAdminEmail(email: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!email) return false;
  const listed = (env.MARKETPLACE_ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  return listed.includes(email.toLowerCase());
}

export async function isPlatformAdmin({ userId, tenantId }: { userId: string; tenantId: string }): Promise<boolean> {
  try {
    const me = await prisma.user.findUnique({ where: { id: userId, tenantId }, select: { email: true, emailVerifiedAt: true } });
    return !!me?.emailVerifiedAt && isPlatformAdminEmail(me.email);
  } catch (err) {
    logger.error({ err }, "platform administrator check could not read the account");
    return false;
  }
}
