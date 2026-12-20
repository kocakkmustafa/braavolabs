import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { currentTenantId } from "../../lib/tenant-context";
import { lockMembership } from "./access";
import { bindKnowledgeDocument } from "./knowledge-source";

// BRA-532 (SOH-11) trusted selection and authenticated bridge for #721/#733.
//
// Two sides with different trust:
//  - issueGrant: the TRUSTED HOST side. Only in-process host code that ran a
//    real picker for an authenticated actor may call it. It is never reachable
//    from HTTP and never accepts a path, handle or actor from a request.
//  - select / answer / revoke / list: the AUTHENTICATED BRIDGE. The actor comes
//    only from the verified session (req.auth); the body carries selectors
//    (companyId, a single-use grant, a documentId, a query), never identity.
//
// A grant is single-use, short-lived and pinned to the membership row version
// at pick time. Selection fails if the actor lost, changed or regained the
// membership in between. A selection then re-checks the same version on every
// answer through bindKnowledgeDocument and drops itself on the first failure.
// Flag KNOWLEDGE_SELECTION is OFF by default; while OFF every call is null.

type Auth = { tenantId: string; userId: string };
type Actor = Auth & { companyId: string };
type DocumentSource = { signal: AbortSignal; read(): Promise<string | null> };
type Binding = NonNullable<Awaited<ReturnType<typeof bindKnowledgeDocument>>>;

const GRANT_TTL_MS = 60_000;
const SELECTION_TTL_MS = 30 * 60_000;
const MAX_SELECTIONS_PER_USER = 4;
const MAX_PENDING_GRANTS_PER_USER = 4;
// Process-wide ceilings so many accounts cannot make every request's scan
// arbitrarily expensive.
const MAX_GRANTS = 2048;
const MAX_SELECTIONS = 4096;

const id = z.string().min(1).max(128);
const selectInput = z.object({ companyId: id, grant: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const answerInput = z.object({ companyId: id, documentId: z.string().uuid(), query: z.string().max(256).refine(q => q.trim().length > 0) }).strict();
const revokeInput = z.object({ documentId: z.string().uuid() }).strict();

export const knowledgeSelectionEnabled = () => process.env.KNOWLEDGE_SELECTION === "true";

async function membershipVersion(actor: Actor) {
  if (!knowledgeSelectionEnabled() || currentTenantId() !== actor.tenantId) return null;
  return tenantTx(async tx => {
    const m = await lockMembership(tx, actor, actor.companyId);
    // An archived company accepts no new grant or selection.
    const live = await tx.company.findFirst({
      where: { id: actor.companyId, tenantId: actor.tenantId, status: { not: "ARCHIVED" } }, select: { id: true },
    });
    if (!live) return null;
    return JSON.stringify([m.membershipId, m.role, m.tenantRole, m.authorityVersion]);
  }).catch(() => null);
}

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

type Grant = { actor: Actor; source: DocumentSource; version: string; expiresAt: number };
type Selection = {
  companyId: string; binding: Binding; version: string; expiresAt: number;
  signal: AbortSignal; probe: { failed: boolean };
};

export function createKnowledgeSelection({ now = () => Date.now() }: { now?: () => number } = {}) {
  const grants = new Map<string, Grant>();
  const selections = new Map<string, Map<string, Selection>>();
  const userKey = ({ tenantId, userId }: Auth) => JSON.stringify([tenantId, userId]);

  // Turning the flag off is an emergency stop: every grant and selection is
  // destroyed, so turning it on again revives nothing. Closed sources and
  // dead bindings leave the registry instead of holding the cap.
  // Marks reads made on behalf of one answer call, so concurrent calls cannot
  // make a self-revoked binding look alive.
  const answerCall = new AsyncLocalStorage<{ read: boolean }>();

  function sweep() {
    const t = now();
    const off = !knowledgeSelectionEnabled();
    for (const [token, g] of grants) {
      if (off || g.expiresAt <= t || g.source.signal.aborted) grants.delete(token);
    }
    for (const [key, own] of selections) {
      for (const [documentId, s] of own) {
        if (off || s.expiresAt <= t || s.signal.aborted || s.probe.failed) {
          s.binding.revoke();
          own.delete(documentId);
        }
      }
      if (!own.size) selections.delete(key);
    }
  }
  const selectionCount = () => [...selections.values()].reduce((n, own) => n + own.size, 0);
  const pendingFor = (actor: Auth) => [...grants.values()].filter(g => userKey(g.actor) === userKey(actor)).length;

  // Trusted host only. The host's picker produced `source` for this
  // authenticated actor. Returns an opaque token for the bridge, or null.
  async function issueGrant(actor: Actor, source: DocumentSource) {
    sweep();
    if (!knowledgeSelectionEnabled() || source.signal.aborted) return null;
    if (pendingFor(actor) >= MAX_PENDING_GRANTS_PER_USER || grants.size >= MAX_GRANTS) return null;
    const version = await membershipVersion(actor);
    // Count again after the last await: concurrent issues may fill the cap.
    if (!version || source.signal.aborted || !knowledgeSelectionEnabled() ||
        pendingFor(actor) >= MAX_PENDING_GRANTS_PER_USER || grants.size >= MAX_GRANTS) return null;
    const token = randomBytes(32).toString("base64url");
    grants.set(token, { actor: { ...actor }, source, version, expiresAt: now() + GRANT_TTL_MS });
    return token;
  }

  async function select(auth: Auth, input: unknown) {
    sweep();
    const parsed = selectInput.safeParse(input);
    if (!knowledgeSelectionEnabled() || !parsed.success) return null;
    const { companyId, grant: token } = parsed.data;
    let match: [string, Grant] | undefined;
    for (const entry of grants) if (sameText(entry[0], token)) match = entry;
    if (!match) return null;
    const [key, grant] = match;
    // Single use: consume before any await, whatever the outcome.
    grants.delete(key);
    const actor = { tenantId: auth.tenantId, userId: auth.userId, companyId };
    if (grant.actor.tenantId !== actor.tenantId || grant.actor.userId !== actor.userId ||
        grant.actor.companyId !== companyId || grant.expiresAt <= now()) return null;
    if ((selections.get(userKey(auth))?.size ?? 0) >= MAX_SELECTIONS_PER_USER) return null;
    const version = await membershipVersion(actor);
    if (!version || version !== grant.version) return null;
    // Observe the reader so a binding that revoked itself (content change,
    // reader failure, closed source) is detected and removed from the cap.
    const probe = { failed: false };
    let pinnedDigest: string | null = null;
    const observed: DocumentSource = {
      signal: grant.source.signal,
      async read() {
        const call = answerCall.getStore();
        if (call) call.read = true;
        const text = await grant.source.read().catch(() => null);
        const digest = typeof text === "string" ? createHash("sha256").update(text).digest("hex") : null;
        pinnedDigest ??= digest;
        if (!digest || digest !== pinnedDigest) probe.failed = true;
        return text;
      },
    };
    const binding = await bindKnowledgeDocument(actor, observed);
    if (!binding) return null;
    // Re-check after the first read: a revocation during binding wins.
    if (!knowledgeSelectionEnabled() || await membershipVersion(actor) !== version) {
      binding.revoke();
      return null;
    }
    // Read the registry after the last await: concurrent selects may have
    // filled the cap. No await between this check and the insert.
    const own = selections.get(userKey(auth)) ?? new Map<string, Selection>();
    if (own.size >= MAX_SELECTIONS_PER_USER || selectionCount() >= MAX_SELECTIONS) {
      binding.revoke();
      return null;
    }
    own.set(binding.documentId, {
      companyId, binding, version, expiresAt: now() + SELECTION_TTL_MS, signal: grant.source.signal, probe,
    });
    selections.set(userKey(auth), own);
    return { documentId: binding.documentId };
  }

  async function answer(auth: Auth, input: unknown) {
    sweep();
    const parsed = answerInput.safeParse(input);
    if (!knowledgeSelectionEnabled() || !parsed.success) return null;
    const { companyId, documentId, query } = parsed.data;
    const own = selections.get(userKey(auth));
    const selection = own?.get(documentId);
    if (!own || !selection || selection.companyId !== companyId) return null;
    // A call outside the actor's tenant context is refused without touching
    // the selection (HTTP always runs inside it; see authMiddleware).
    if (currentTenantId() !== auth.tenantId) return null;
    const call = { read: false };
    const result = await answerCall.run(call, () => selection.binding.answer({ ...auth, companyId }, query));
    // The flag may have been turned off while the answer was pending.
    if (result && knowledgeSelectionEnabled()) return result;
    // A miss and a revocation look the same to the caller. Drop the selection
    // when authority no longer holds, or when the binding did not even read
    // (it revoked itself), so a later answer cannot revive it.
    if (!knowledgeSelectionEnabled() || selection.probe.failed || !call.read ||
        await membershipVersion({ ...auth, companyId }) !== selection.version) {
      selection.binding.revoke();
      own.delete(documentId);
    }
    return null;
  }

  function revoke(auth: Auth, input: unknown) {
    sweep();
    const parsed = revokeInput.safeParse(input);
    const own = selections.get(userKey(auth));
    const selection = parsed.success ? own?.get(parsed.data.documentId) : undefined;
    if (!own || !selection || !parsed.success) return false;
    selection.binding.revoke();
    own.delete(parsed.data.documentId);
    return true;
  }

  // Membership hook: drop every grant and selection of one member in one
  // company (removal, demotion) or all of a user's when companyId is omitted.
  function revokeMember(auth: Auth, companyId?: string) {
    sweep();
    let dropped = 0;
    for (const [token, g] of grants) {
      if (userKey(g.actor) === userKey(auth) && (!companyId || g.actor.companyId === companyId)) {
        grants.delete(token);
        dropped++;
      }
    }
    const own = selections.get(userKey(auth));
    for (const [documentId, s] of own ?? []) {
      if (!companyId || s.companyId === companyId) {
        s.binding.revoke();
        own!.delete(documentId);
        dropped++;
      }
    }
    if (own && !own.size) selections.delete(userKey(auth));
    return dropped;
  }

  // Company hook: drop every grant and selection pinned to one company of one
  // tenant (archive, deletion), whoever holds them.
  function revokeCompany(tenantId: string, companyId: string) {
    sweep();
    let dropped = 0;
    for (const [token, g] of grants) {
      if (g.actor.tenantId === tenantId && g.actor.companyId === companyId) {
        grants.delete(token);
        dropped++;
      }
    }
    for (const [key, own] of selections) {
      if (JSON.parse(key)[0] !== tenantId) continue;
      for (const [documentId, s] of own) {
        if (s.companyId === companyId) {
          s.binding.revoke();
          own.delete(documentId);
          dropped++;
        }
      }
      if (!own.size) selections.delete(key);
    }
    return dropped;
  }

  // Lists only selections whose pinned authority still holds; stale ones are
  // destroyed here as well.
  async function list(auth: Auth, companyId: string) {
    sweep();
    const own = selections.get(userKey(auth));
    if (!knowledgeSelectionEnabled() || !own || currentTenantId() !== auth.tenantId) return [];
    const version = await membershipVersion({ ...auth, companyId });
    const live: Array<{ documentId: string }> = [];
    for (const [documentId, s] of own) {
      if (s.companyId !== companyId) continue;
      if (version && s.version === version) live.push({ documentId });
      else { s.binding.revoke(); own.delete(documentId); }
    }
    return live;
  }

  // Emergency stop hook for callers that refuse before reaching the registry
  // (the router gate): destroys everything while the flag is off.
  function purge() {
    if (!knowledgeSelectionEnabled()) sweep();
  }

  // Periodic sweep for the host timer: expiry, closed sources, failed probes,
  // and the emergency stop when the flag was turned off without traffic.
  function tick() {
    sweep();
    return { grants: grants.size, selections: selectionCount() };
  }

  return { issueGrant, select, answer, revoke, revokeMember, revokeCompany, list, purge, tick };
}

export type KnowledgeSelection = ReturnType<typeof createKnowledgeSelection>;
