import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "../../lib/logger";
import { createKnowledgeSelection } from "./knowledge-selection";
import { registerKnowledgeSelectionHooks, revokeKnowledgeCompany, revokeKnowledgeMember } from "./knowledge-selection-hooks";
import { knowledgeSelectionRouter, type SelectionRelay } from "./knowledge-selection-router";

// BRA-532 (SOH-11) host composition for the trusted document selection.
// The contract a desktop picker calls is written in knowledge-selection-host.md.
//
// One registry per API process. It is process-local on purpose: grants and
// selections never touch the database or Redis, so a restart or another
// replica simply has none (every miss is the same 404). Authority does not
// depend on this registry: every select and answer re-reads the membership row
// versions, so a removal or demotion committed anywhere refuses the next
// answer even on a replica that never ran the hooks below. The hooks only
// destroy state early in the process that ran the change.
export const knowledgeSelection = createKnowledgeSelection();

type Auth = { tenantId: string; userId: string };
type Actor = Auth & { companyId: string };

// The desktop #185 reader shape (selectKnowledgeDocument): an explicitly
// picked handle, readable only while the OS permission holds, revoked on the
// first failed read.
export type HostReader = { signal: AbortSignal; read(): Promise<string | null>; revoke(): void };

// In-process host. Only code that ran a real picker for this authenticated
// actor may call this; the actor never comes from a request body.
export async function issueKnowledgeGrant(actor: Actor, reader: HostReader) {
  const source = {
    signal: reader.signal,
    async read() {
      const text = await reader.read().catch(() => null);
      if (typeof text !== "string") reader.revoke();
      return typeof text === "string" ? text : null;
    },
  };
  const token = await knowledgeSelection.issueGrant(actor, source).catch(() => null);
  if (!token) reader.revoke();
  return token;
}

// Relayed host for a remote desktop picker. The desktop keeps the #185 handle;
// the server never holds a path or handle and never reads a file itself. The
// desktop sends the text its reader returned on each grant, select and answer
// request, and the server reader yields that text only inside the same
// request, only to the same authenticated user. The binding pins the digest of
// the first read, so changed content, a missing read (desktop permission lost)
// or a membership change drops the selection for good.
const relayed = new AsyncLocalStorage<{ owner: string; content: string | null }>();
const ownerOf = ({ tenantId, userId }: Auth) => JSON.stringify([tenantId, userId]);

function relayedReader(owner: string) {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    async read() {
      const call = relayed.getStore();
      return call && call.owner === owner ? call.content : null;
    },
  };
}

const relay: SelectionRelay = {
  async issue(auth, companyId, content) {
    return relayed.run({ owner: ownerOf(auth), content }, () =>
      knowledgeSelection.issueGrant({ ...auth, companyId }, relayedReader(ownerOf(auth))).catch(() => null));
  },
  run(auth, content, work) {
    return relayed.run({ owner: ownerOf(auth), content }, work);
  },
};

export const knowledgeSelectionHttpRouter = () => knowledgeSelectionRouter(knowledgeSelection, undefined, relay);

// Membership hooks: the membership, company and account code calls the
// import-free knowledge-selection-hooks module; loading this host registers
// the handlers there. A failure is logged, never thrown into the caller.
registerKnowledgeSelectionHooks({
  member(auth, companyId) {
    try { knowledgeSelection.revokeMember(auth, companyId); }
    catch (err) { logger.warn({ err }, "knowledge selection member revoke failed"); }
  },
  company(tenantId, companyId) {
    try { knowledgeSelection.revokeCompany(tenantId, companyId); }
    catch (err) { logger.warn({ err }, "knowledge selection company revoke failed"); }
  },
});
export { revokeKnowledgeCompany, revokeKnowledgeMember };

// Periodic sweep so a flag turned OFF at runtime destroys everything even when
// no request arrives, and expired grants and selections leave memory.
export function startKnowledgeSelectionSweep(intervalMs = 30_000) {
  const timer = setInterval(() => {
    try { knowledgeSelection.tick(); }
    catch (err) { logger.warn({ err }, "knowledge selection sweep failed"); }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
