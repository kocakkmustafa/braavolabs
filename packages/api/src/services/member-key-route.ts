// EKP-03 c (BRA-453): a run paid with its owner's own provider key.
//
// Active only with MEMBER_PROVIDER_KEYS and PROVIDER_SPEND_CAP both on: without
// spend holds a member's money would pass every budget. The first choice of
// this route is written once to the run (`runs.member_payer_*`, with the log
// row `run.member_key.bound`), only for the owner who consented; from then on
// every loop of the run is paid with that member's key or refused. It never
// moves to another member's key or to the company's.
// See modules/spend-cap/spend-policy.md, "Member keys".
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../lib/db";
import { currentMemberPayer, currentRunRequester, releaseMemberConfig } from "../lib/member-key-scope";
import { SpendBlocked } from "../lib/provider-reservation";
import { runWithTenant } from "../lib/tenant-context";
import { isModelCompatibleWithProvider, LOCAL_PROVIDERS, PROVIDER_DEFAULT_MODELS, type AIClientConfig } from "./ai-client";
import { MEMBER_PROVIDERS, useRunOwnerProviderKey, type MemberProvider } from "./member-provider-key";

type Tx = Prisma.TransactionClient;
type Scope = { tenantId: string; companyId: string; runId: string };
export type MemberKeyLink = { userId: string; config: AIClientConfig };

export const MEMBER_KEY_BOUND = "run.member_key.bound";
/** Not a secret. Keeps truthiness guards valid; the key itself is read per send. */
const MEMBER_CREDENTIAL_MARKER = "[member-credential]";

export const memberKeysOn = () => process.env.MEMBER_PROVIDER_KEYS === "true";
const refuse = () => new SpendBlocked("member-key-unavailable");

/** The payer on the run and every logged choice: all of them must name the same person and provider. */
async function bindings(tx: Tx, { tenantId, runId }: Scope): Promise<{ details: unknown }[]> {
  const run = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { memberPayerUserId: true, memberPayerProvider: true } });
  const logged = await tx.activityLog.findMany({
    where: { tenantId, action: MEMBER_KEY_BOUND, resource: "run", resourceId: runId }, select: { details: true }, take: 100,
  });
  return run?.memberPayerUserId ? [{ details: { userId: run.memberPayerUserId, provider: run.memberPayerProvider } }, ...logged] : logged;
}

const record = (b: { details: unknown }) => (b.details ?? {}) as { userId?: unknown; provider?: unknown };

const ofSchedule = async (tx: Tx, { tenantId, runId }: Scope) => await tx.workSession.count({
  where: { tenantId, schedulePipelineId: { not: null }, members: { some: { runId, tenantId } } } }) > 0;

/** Read under the run's tenant; an unreadable record refuses instead of choosing a payer. */
async function read<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await runWithTenant(tenantId, () => tenantTx(work));
  } catch (err) {
    throw err instanceof SpendBlocked ? err : refuse();
  }
}

/**
 * Refuse any other credential on a run a member already pays for: a takeover,
 * the server's CLI, and before every turn a loop that began on the company's
 * link while another loop of the same run moved to the member's key.
 */
export async function refuseIfMemberBound(scope: Scope): Promise<void> {
  if (await read(scope.tenantId, async tx => (await bindings(tx, scope)).length > 0)) throw refuse();
}

/**
 * The member link that must serve this loop, or null when the company's own
 * chain does. `head` is the company's first link: a member key replaces only
 * the credential of that provider, never the provider choice, a local default
 * or a company proxy (whose host would receive the key). A company without any
 * provider row runs on the owner's key for the agent's model.
 */
export async function memberKeyLink(scope: Scope, head: AIClientConfig | undefined, agentModel?: string): Promise<MemberKeyLink | null> {
  const { tenantId, companyId, runId } = scope;
  return read(tenantId, async tx => {
    const bound = await bindings(tx, scope);
    const company = () => { if (bound.length) throw refuse(); return null; };
    if (process.env.PROVIDER_SPEND_CAP !== "true") return company();
    const run = await tx.run.findFirst({
      where: { id: runId, tenantId, workspaceId: companyId, pipeline: { companyId, company: { tenantId } } },
      select: { ownerUserId: true, pipeline: { select: { enabled: true } } },
    });
    // A disabled pipeline never spends a member's key (the locked selection refuses it): do not bind its run to one.
    const userId = run?.pipeline.enabled ? run.ownerUserId : null;
    // OTO-06: the owner of a scheduled run lent their computer, not their money: the company pays, as for every schedule.
    if (userId && await ofSchedule(tx, scope)) return company();
    if (!userId || bound.some(b => record(b).userId !== userId)) return company();
    const keys = await tx.memberProviderKey.findMany({
      where: { tenantId, membership: { tenantId, companyId, userId, company: { tenantId }, user: { tenantId } } },
      select: { provider: true },
    });
    const held = MEMBER_PROVIDERS.filter(p => keys.some(k => k.provider === p));
    let provider: MemberProvider | undefined;
    const recorded = bound.length ? record(bound[0]).provider : undefined;
    if (head) {
      if (!LOCAL_PROVIDERS.has(head.provider) && !head.baseUrl?.trim()) provider = held.find(p => p === head.provider);
    } else if (held.length && await tx.userAIConfig.count({ where: { tenantId } }) === 0) {
      provider = recorded !== undefined ? held.find(p => p === recorded) : (agentModel && held.find(p => isModelCompatibleWithProvider(p, agentModel))) || (held.length === 1 ? held[0] : undefined);
    }
    if (!provider || bound.some(b => record(b).provider !== provider)) return company();
    // Someone else's direct request never spends the owner's key, nor quietly the company's instead.
    const requester = currentRunRequester();
    if (requester !== undefined && requester !== userId) throw refuse();
    if (!bound.length) {
      // Nobody but the consenting owner becomes the payer. A second loop of the
      // same run waits here for the row and then needs the same payer.
      const own = { id: runId, tenantId, ownerUserId: userId, ownerConsentUserId: userId };
      const set = await tx.run.updateMany({ where: { ...own, memberPayerUserId: null }, data: { memberPayerUserId: userId, memberPayerProvider: provider } });
      if (!set.count) {
        if (await tx.run.count({ where: { ...own, memberPayerUserId: userId, memberPayerProvider: provider } }) !== 1) throw refuse();
        return link(userId, provider, head);
      }
      await tx.activityLog.create({ data: {
        tenantId, actor: "system", action: MEMBER_KEY_BOUND, resource: "run", resourceId: runId, details: { userId, provider },
      } });
    }
    return link(userId, provider, head);
  });
}

const link = (userId: string, provider: MemberProvider, head: AIClientConfig | undefined): MemberKeyLink => ({ userId, config: {
  provider, model: head?.model ?? PROVIDER_DEFAULT_MODELS[provider], apiKey: MEMBER_CREDENTIAL_MARKER,
  getApiKey: () => { throw refuse(); },
} });

/**
 * The config for exactly one send. The key is selected again under the run,
 * membership, consent and owner locks, read once by the transport and dropped.
 */
export async function memberSendConfig(scope: Scope, config: AIClientConfig): Promise<AIClientConfig> {
  const payer = currentMemberPayer();
  if (!payer || payer.runId !== scope.runId) throw refuse();
  // The Anthropic SDK prints request headers, the key included, in this mode.
  if (process.env.DEBUG === "true") throw refuse();
  let key: string | undefined;
  try {
    await runWithTenant(scope.tenantId, () => useRunOwnerProviderKey(
      { tenantId: scope.tenantId, runId: scope.runId, provider: config.provider as MemberProvider, ownerUserId: payer.userId },
      (_provider, value) => { key = value; },
    ));
  } catch {
    throw refuse();
  }
  return releaseMemberConfig({
    provider: config.provider, model: config.model, apiKey: MEMBER_CREDENTIAL_MARKER,
    getApiKey: () => {
      const value = key;
      key = undefined;
      if (!value) throw refuse();
      return value;
    },
  });
}
