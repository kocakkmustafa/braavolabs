// BRA-453. Server-only. The authenticated caller supplies the actor, never a
// requested key owner. EKP-03 (Claude): the registration route derives the
// membership from the session (registerOwnMemberProviderKey), and the run path
// derives the whole binding from the run record (useRunOwnerProviderKey). Both
// stay behind MEMBER_PROVIDER_KEYS (OFF). Paid dispatch: member-key-route.ts.
import { planHash } from "./run-consent";
import type { Prisma } from "@prisma/client";
import type { AuthPayload } from "../middleware/auth";
import { z } from "zod";
import { tenantTx } from "../lib/db";
import { decryptForTenant, encryptForTenant } from "../lib/encryption";
import { currentJobPlan, currentRunRequester } from "../lib/member-key-scope";
import { logger } from "../lib/logger";
import { currentTenantId } from "../lib/tenant-context";

const id = z.string().min(1).max(256).regex(/^\S+$/);
const binding = z.object({
  tenantId: id, userId: id, companyId: id, membershipId: id,
  provider: z.enum(["ANTHROPIC", "OPENAI", "GOOGLE", "MISTRAL", "GROQ",
    "OPENROUTER", "DEEPSEEK", "KIMI", "QWEN", "CEREBRAS", "ZHIPU"]),
}).strict();
const runBinding = binding.extend({ runId: id });
/** Makes memory vectors and nothing else: a run never selects, quotes or signs this key. */
export const MEMORY_KEY_PROVIDER = "VOYAGE" as const;
const stored = binding.extend({ provider: z.enum([...binding.shape.provider.options, MEMORY_KEY_PROVIDER]) });
type Binding = z.infer<typeof stored>;
const secret = z.string().min(1).max(8192).regex(/^[!-~]+$/);

// Pass the verified session separately from the queued binding. A complete
// binding for another member confers no authority, even for administrators.
type Session = Pick<AuthPayload, "tenantId" | "userId">;
function requireActor(auth: Session, b: Binding) {
  if (b.tenantId !== currentTenantId() || auth.tenantId !== b.tenantId || auth.userId !== b.userId) {
    throw new Error();
  }
}

function aad(b: Binding) {
  return JSON.stringify(["member-provider-key", b.tenantId, b.companyId, b.userId, b.membershipId, b.provider]);
}

async function guarded(work: () => Promise<void>) {
  try {
    await work();
  } catch {
    // Never forward validation, storage or transport errors (including causes).
    throw new Error("Member credential unavailable");
  }
}

type Tx = Prisma.TransactionClient;
/** What a run may be paid with. */
export type MemberProvider = z.infer<typeof binding>["provider"];
export const MEMBER_PROVIDERS = binding.shape.provider.options;
/** What a member may register: the above and the memory key. */
export type StoredProvider = Binding["provider"];
export const STORED_PROVIDERS = stored.shape.provider.options;

/** Inside the caller's transaction: the membership row must still be exactly this binding. */
async function writeKey(tx: Tx, b: Binding, key: string | null): Promise<boolean> {
  const { tenantId, userId, companyId, membershipId, provider } = b;
  const member = await tx.companyMember.findFirst({
    where: { tenantId, id: membershipId, companyId, userId, company: { tenantId }, user: { tenantId } },
    select: { id: true },
  });
  if (!member) throw new Error();
  const scope = { tenantId, membershipId, provider };
  if (key === null) {
    return (await tx.memberProviderKey.deleteMany({ where: scope })).count > 0;
  } else {
    const ciphertext = encryptForTenant(secret.parse(key), tenantId, aad(b));
    await tx.memberProviderKey.upsert({
      where: { tenantId_membershipId_provider: scope },
      create: { ...scope, ciphertext }, update: { ciphertext }, select: { provider: true },
    });
    return true;
  }
}

/** Replace only the authenticated member's key. Null explicitly revokes it. */
export function setMemberProviderKey(auth: Session, input: Binding, key: string | null): Promise<void> {
  return guarded(async () => {
    const b = stored.parse(input);
    requireActor(auth, b);
    if (key !== null) secret.parse(key);
    await tenantTx(async tx => { await writeKey(tx, b, key); });
  });
}

/** EKP-03 entry points refuse while MEMBER_PROVIDER_KEYS is off, whoever the caller is. */
const enabled = () => process.env.MEMBER_PROVIDER_KEYS === "true";

const ownScope = z.object({ companyId: id, provider: stored.shape.provider }).strict();

/**
 * EKP-03 trusted registration. The caller names only the team and provider;
 * tenant, user and the current membership come from the verified session and
 * the database, in one transaction. A body can never name a key owner.
 */
export function registerOwnMemberProviderKey(
  auth: Session, input: z.infer<typeof ownScope>, key: string | null,
): Promise<void> {
  return guarded(async () => {
    if (!enabled()) throw new Error();
    const { companyId, provider } = ownScope.parse(input);
    const { tenantId, userId } = auth;
    if (!tenantId || tenantId !== currentTenantId()) throw new Error();
    if (key !== null) secret.parse(key);
    await tenantTx(async tx => {
      const member = await tx.companyMember.findFirst({
        where: { tenantId, companyId, userId, company: { tenantId }, user: { tenantId } },
        select: { id: true },
      });
      if (!member) throw new Error();
      const changed = await writeKey(tx, stored.parse({ tenantId, userId, companyId, membershipId: member.id, provider }), key);
      // Who changed which provider for which team; never key material. A revoke of nothing is not logged.
      if (changed) await tx.activityLog.create({
        data: {
          tenantId, actor: userId, action: key === null ? "member.provider_key.revoke" : "member.provider_key.set",
          resource: "company", resourceId: companyId, details: { provider },
        },
      });
    });
  });
}

/** Which providers the caller's own current membership holds a key for. Never key material. */
export async function listOwnMemberProviders(auth: Session, companyId: string): Promise<StoredProvider[]> {
  let out: StoredProvider[] = [];
  await guarded(async () => {
    if (!enabled()) throw new Error();
    const team = id.parse(companyId);
    const { tenantId, userId } = auth;
    if (!tenantId || tenantId !== currentTenantId()) throw new Error();
    out = await tenantTx(async tx => {
      const member = await tx.companyMember.findFirst({
        where: { tenantId, companyId: team, userId, company: { tenantId }, user: { tenantId } },
        select: { id: true },
      });
      if (!member) throw new Error();
      const rows = await tx.memberProviderKey.findMany({
        where: { tenantId, membershipId: member.id }, select: { provider: true }, orderBy: { provider: "asc" },
      });
      return rows.map(r => r.provider as StoredProvider);
    });
  });
  return out;
}

/**
 * The caller's own key for memory vectors in one team, or undefined: none registered, no AI consent, team not active
 * or membership gone. There is no key of the server behind it. Use it only for this person's own text, and never keep it.
 */
export async function ownMemoryKey(auth: Session, companyId: string): Promise<string | undefined> {
  const { tenantId, userId } = auth;
  if (!enabled() || !tenantId || !userId || !companyId || tenantId !== currentTenantId()) return undefined;
  const row = await tenantTx(tx => tx.memberProviderKey.findFirst({
    where: { tenantId, provider: MEMORY_KEY_PROVIDER, membership: {
      tenantId, companyId, userId, company: { tenantId, status: "ACTIVE" }, user: { tenantId, aiConsentAt: { not: null } },
    } },
    select: { ciphertext: true, membershipId: true },
  }));
  if (!row) return undefined;
  try {
    if (!row.ciphertext.startsWith("v4:")) throw new Error();
    const b = stored.parse({ tenantId, userId, companyId, membershipId: row.membershipId, provider: MEMORY_KEY_PROVIDER });
    return secret.parse(decryptForTenant(row.ciphertext, tenantId, aad(b)));
  } catch {
    // Never forward the cause. An unreadable key is no key: text search goes on and says so.
    logger.warn({ tenantId, companyId }, "Memory key unreadable");
    return undefined;
  }
}

/**
 * One fresh selection per attempt. Only a trusted, synchronous server adapter may
 * receive the key. Never supply a model/tool callback or a user-defined URL.
 * Keep the row locks through handoff. Never retry on an ambiguous outcome.
 */
export function useMemberProviderKey(
  auth: Session,
  input: z.infer<typeof runBinding>,
  handoff: (provider: MemberProvider, key: string) => undefined,
): Promise<void> {
  return guarded(async () => {
    const b = runBinding.parse(input);
    requireActor(auth, b);
    await tenantTx(tx => selectAndHandoff(tx, b, handoff));
  });
}

/**
 * EKP-03 run path. The trusted record is the run itself: its tenant, team
 * (workspace) and owner, plus that owner's current membership of the team, are
 * read from the database, never from the caller. The same locked selection
 * then rechecks everything, so a removed membership (its keys cascade away), a
 * changed owner, a stopped run, an inactive team or withdrawn consent refuses.
 * `ownerUserId` only narrows: the owner the caller's spend approval was made for.
 */
export function useRunOwnerProviderKey(
  input: { tenantId: string; runId: string; provider: MemberProvider; ownerUserId?: string },
  handoff: (provider: MemberProvider, key: string) => undefined,
): Promise<void> {
  return guarded(async () => {
    if (!enabled()) throw new Error();
    const { tenantId, runId, provider, ownerUserId } = z.object({
      tenantId: id, runId: id, provider: binding.shape.provider, ownerUserId: id.optional(),
    }).strict().parse(input);
    if (tenantId !== currentTenantId()) throw new Error();
    await tenantTx(async tx => {
      const run = await tx.run.findFirst({
        where: { id: runId, tenantId }, select: { ownerUserId: true, workspaceId: true, pipelineId: true, createdAt: true },
      });
      if (!run?.ownerUserId || !run.workspaceId) throw new Error();
      const owner = run.ownerUserId;
      const requester = currentRunRequester();
      if ((ownerUserId !== undefined && ownerUserId !== owner) || (requester !== undefined && requester !== owner)) throw new Error();
      const member = await tx.companyMember.findFirst({
        where: { tenantId, companyId: run.workspaceId, userId: owner },
        select: { id: true },
      });
      if (!member) throw new Error();
      const b = runBinding.parse({
        tenantId, userId: owner, companyId: run.workspaceId, membershipId: member.id, provider, runId,
      });
      // A run started by its owner carries no assignment. After that, only the
      // owner's own latest act binds their key: someone else cannot make a
      // member pay by assignment, retry, resume, continue or a restarting
      // approval, and the owner's own such act afterwards is their consent.
      // Read only once the run row is held FOR SHARE: a reassignment updates
      // that row and writes its log in one transaction, so every committed
      // one is visible here and none can commit until this one ends.
      const ownerConsents = async () => {
        const now = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { ownerConsentUserId: true, ownerConsentPlanHash: true,
          memberPayerUserId: true, memberPayerProvider: true, pipeline: { select: { steps: true } } } });
        // A queue job runs the steps it loaded, also after an edit: the owner must have accepted those.
        const job = currentJobPlan();
        if (!now || (job && job.steps === undefined)) return false;
        return now.ownerConsentUserId === owner && now.ownerConsentPlanHash === planHash(job ? job.steps : now.pipeline.steps)
          && (now.memberPayerUserId === null || (now.memberPayerUserId === owner && now.memberPayerProvider === provider));
      };
      // The history must say the same as the consent on the run.
      const ownerActedLast = async () => {
        const newest = { orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }], take: 5 };
        const assigned = await tx.activityLog.findMany({
          where: { tenantId, action: "run.owner.assign", resource: "run", resourceId: runId },
          ...newest, select: { actor: true, details: true, createdAt: true },
        });
        if (assigned.length && (assigned[0].details as { ownerUserId?: unknown } | null)?.ownerUserId !== owner) return false;
        // An ordinary approval of a waiting run is a decision, not a restart.
        const logged = await tx.activityLog.findMany({
          where: { tenantId, OR: [
            { action: { in: ["run.retry", "run.resume"] }, resource: "run", resourceId: runId },
            { action: { in: ["approval.approved", "approval.takeover_started"] }, resource: "approval", AND: [
              { details: { path: ["runId"], equals: runId } }, { details: { path: ["restartedInactiveRun"], equals: true } }] },
          ] },
          ...newest, select: { actor: true, createdAt: true },
        });
        const claims = await tx.handoffLedger.findMany({
          where: { tenantId, runId, claimedAt: { not: null } },
          orderBy: [{ claimedAt: "desc" }, { id: "desc" }], take: 5, select: { claimedBy: true, claimedAt: true },
        });
        const acts = [...assigned, ...logged, ...claims.map(c => ({ actor: c.claimedBy, createdAt: c.claimedAt! }))];
        const last = Math.max(run.createdAt.getTime(), ...acts.map(a => a.createdAt.getTime()));
        // Two people in the same millisecond: no order can be proven, so it is not the owner's.
        if (acts.some(a => a.createdAt.getTime() === last && a.actor !== owner)) return false;
        // The runner reads the live steps: a plan someone else changed after the owner's last act is not the owner's plan.
        return !(await tx.activityLog.findFirst({
          where: { tenantId, action: { in: ["pipeline.revision", "pipeline.revision.restore"] }, resource: "pipeline",
            resourceId: run.pipelineId, actor: { not: owner }, createdAt: { gte: new Date(last) } },
          select: { id: true },
        }));
      };
      await selectAndHandoff(tx, b, handoff, async () => await ownerConsents() && await ownerActedLast());
    });
  });
}

async function selectAndHandoff(
  tx: Tx, b: z.infer<typeof runBinding>, handoff: (provider: MemberProvider, key: string) => undefined,
  lockedCheck: () => Promise<boolean> = async () => true,
) {
  const { tenantId, userId, companyId, membershipId, provider, runId } = b;
  const rows = await tx.$queryRaw<{ ciphertext: string }[]>`
    SELECT k.ciphertext FROM member_provider_keys k
    JOIN company_members m ON m.id = k.membership_id AND m.tenant_id = k.tenant_id
    JOIN users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
    JOIN companies c ON c.id = m.company_id AND c.tenant_id = m.tenant_id
    JOIN pipelines p ON p.company_id = c.id
    JOIN runs r ON r.pipeline_id = p.id AND r.tenant_id = c.tenant_id AND r.workspace_id = c.id
    WHERE k.tenant_id = ${tenantId} AND k.membership_id = ${membershipId}
      AND k.provider = ${provider}::"AIProvider" AND u.id = ${userId}
      AND c.id = ${companyId} AND r.id = ${runId} AND r.owner_user_id = u.id
      AND r.status = 'RUNNING' AND (r.state IS NULL OR r.state = 'RUNNING') AND c.status = 'ACTIVE' AND p.enabled
      AND u.ai_consent_at IS NOT NULL
    FOR SHARE OF k, m, u, c, p, r`;
  if (rows.length !== 1 || !rows[0].ciphertext.startsWith("v4:")) throw new Error();
  if (!(await lockedCheck())) throw new Error();
  const key = secret.parse(decryptForTenant(rows[0].ciphertext, tenantId, aad(b)));
  // The locks only cover a synchronous handoff; a returned promise would outlive them.
  const result: unknown = handoff(provider, key);
  if (result !== undefined) throw new Error();
}
