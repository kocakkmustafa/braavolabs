// BRA-453. Server-only. The authenticated caller supplies the actor, never a
// requested key owner. No routes or paid dispatch until a trusted adapter exists.
import type { AuthPayload } from "../middleware/auth";
import { z } from "zod";
import { tenantTx } from "../lib/db";
import { decryptForTenant, encryptForTenant } from "../lib/encryption";
import { currentTenantId } from "../lib/tenant-context";

const id = z.string().min(1).max(256).regex(/^\S+$/);
const binding = z.object({
  tenantId: id, userId: id, companyId: id, membershipId: id,
  provider: z.enum(["ANTHROPIC", "OPENAI", "GOOGLE", "MISTRAL", "GROQ",
    "OPENROUTER", "DEEPSEEK", "KIMI", "QWEN", "CEREBRAS", "ZHIPU"]),
}).strict();
type Binding = z.infer<typeof binding>;
const runBinding = binding.extend({ runId: id });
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

/** Replace only the authenticated member's key. Null explicitly revokes it. */
export function setMemberProviderKey(auth: Session, input: Binding, key: string | null): Promise<void> {
  return guarded(async () => {
    const b = binding.parse(input);
    const { tenantId, userId, companyId, membershipId, provider } = b;
    requireActor(auth, b);
    const ciphertext = key === null ? null : encryptForTenant(secret.parse(key), tenantId, aad(b));
    await tenantTx(async tx => {
      const member = await tx.companyMember.findFirst({
        where: { tenantId, id: membershipId, companyId, userId, company: { tenantId }, user: { tenantId } },
        select: { id: true },
      });
      if (!member) throw new Error();
      const scope = { tenantId, membershipId, provider };
      if (ciphertext === null) {
        await tx.memberProviderKey.deleteMany({ where: scope });
      } else {
        await tx.memberProviderKey.upsert({
          where: { tenantId_membershipId_provider: scope },
          create: { ...scope, ciphertext }, update: { ciphertext }, select: { provider: true },
        });
      }
    });
  });
}

/**
 * One fresh selection per attempt. Only a trusted, synchronous server adapter may
 * receive the key. Never supply a model/tool callback or a user-defined URL.
 * Keep the row locks through handoff. Never retry on an ambiguous outcome.
 */
export function useMemberProviderKey(
  auth: Session,
  input: z.infer<typeof runBinding>,
  handoff: (provider: Binding["provider"], key: string) => undefined,
): Promise<void> {
  return guarded(async () => {
    const b = runBinding.parse(input);
    const { tenantId, userId, companyId, membershipId, provider, runId } = b;
    requireActor(auth, b);
    await tenantTx(async tx => {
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
          AND r.status = 'RUNNING' AND r.state = 'RUNNING' AND c.status = 'ACTIVE' AND p.enabled
          AND u.ai_consent_at IS NOT NULL
        FOR SHARE OF k, m, u, c, p, r`;
      if (rows.length !== 1 || !rows[0].ciphertext.startsWith("v4:")) throw new Error();
      const key = secret.parse(decryptForTenant(rows[0].ciphertext, tenantId, aad(b)));
      handoff(provider, key);
    });
  });
}
