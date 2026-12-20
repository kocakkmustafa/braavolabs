import { randomBytes, timingSafeEqual } from "node:crypto";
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

const id = z.string().min(1).max(128);
const selectInput = z.object({ companyId: id, grant: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const answerInput = z.object({ companyId: id, documentId: z.string().uuid(), query: z.string().min(1).max(256) }).strict();
const revokeInput = z.object({ documentId: z.string().uuid() }).strict();

export const knowledgeSelectionEnabled = () => process.env.KNOWLEDGE_SELECTION === "true";

async function membershipVersion(actor: Actor) {
  if (!knowledgeSelectionEnabled() || currentTenantId() !== actor.tenantId) return null;
  return tenantTx(async tx => {
    const m = await lockMembership(tx, actor, actor.companyId);
    return JSON.stringify([m.membershipId, m.role, m.tenantRole, m.authorityVersion]);
  }).catch(() => null);
}

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

type Grant = { actor: Actor; source: DocumentSource; version: string; expiresAt: number };
type Selection = { companyId: string; binding: Binding; version: string; expiresAt: number };

export function createKnowledgeSelection({ now = () => Date.now() }: { now?: () => number } = {}) {
  const grants = new Map<string, Grant>();
  const selections = new Map<string, Map<string, Selection>>();
  const userKey = ({ tenantId, userId }: Auth) => JSON.stringify([tenantId, userId]);

  function sweep() {
    const t = now();
    for (const [token, g] of grants) if (g.expiresAt <= t || g.source.signal.aborted) grants.delete(token);
    for (const [key, own] of selections) {
      for (const [documentId, s] of own) {
        if (s.expiresAt <= t) { s.binding.revoke(); own.delete(documentId); }
      }
      if (!own.size) selections.delete(key);
    }
  }

  // Trusted host only. The host's picker produced `source` for this
  // authenticated actor. Returns an opaque token for the bridge, or null.
  async function issueGrant(actor: Actor, source: DocumentSource) {
    sweep();
    if (!knowledgeSelectionEnabled() || source.signal.aborted) return null;
    const pending = [...grants.values()].filter(g => userKey(g.actor) === userKey(actor)).length;
    if (pending >= MAX_PENDING_GRANTS_PER_USER) return null;
    const version = await membershipVersion(actor);
    if (!version || source.signal.aborted) return null;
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
    const binding = await bindKnowledgeDocument(actor, grant.source);
    if (!binding) return null;
    // Re-check after the first read: a revocation during binding wins.
    if (!knowledgeSelectionEnabled() || await membershipVersion(actor) !== version) {
      binding.revoke();
      return null;
    }
    // Read the registry after the last await: concurrent selects may have
    // filled the cap. No await between this check and the insert.
    const own = selections.get(userKey(auth)) ?? new Map<string, Selection>();
    if (own.size >= MAX_SELECTIONS_PER_USER) {
      binding.revoke();
      return null;
    }
    own.set(binding.documentId, { companyId, binding, version, expiresAt: now() + SELECTION_TTL_MS });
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
    const result = await selection.binding.answer({ ...auth, companyId }, query);
    if (result) return result;
    // A miss and a revocation look the same to the caller. Drop the selection
    // when authority no longer holds so a later answer cannot revive it.
    if (!knowledgeSelectionEnabled() || await membershipVersion({ ...auth, companyId }) !== selection.version) {
      selection.binding.revoke();
      own.delete(documentId);
    }
    return null;
  }

  function revoke(auth: Auth, input: unknown) {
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
    return dropped;
  }

  function list(auth: Auth, companyId: string) {
    sweep();
    if (!knowledgeSelectionEnabled()) return [];
    return [...(selections.get(userKey(auth)) ?? [])]
      .filter(([, s]) => s.companyId === companyId)
      .map(([documentId]) => ({ documentId }));
  }

  return { issueGrant, select, answer, revoke, revokeMember, list };
}

export type KnowledgeSelection = ReturnType<typeof createKnowledgeSelection>;
