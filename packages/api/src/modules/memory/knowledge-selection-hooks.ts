// BRA-532 (SOH-11) membership change hooks for the trusted document selection.
// Deliberately free of imports so membership, company and account code can
// call it without loading the memory module. The host composition
// (knowledge-selection-host.ts) registers the handlers when it is loaded by
// the API entry point; until then the calls do nothing, which is safe because
// every select and answer re-reads the membership row versions anyway.
type Auth = { tenantId: string; userId: string };
type Handlers = {
  member(auth: Auth, companyId?: string): void;
  company(tenantId: string, companyId: string): void;
};

let handlers: Handlers | null = null;

export function registerKnowledgeSelectionHooks(next: Handlers) {
  handlers = next;
}

// Call after the transaction that removed or changed the membership (or erased
// the user, when companyId is omitted) has committed. Never throws.
export function revokeKnowledgeMember(auth: Auth, companyId?: string) {
  try { handlers?.member(auth, companyId); } catch { /* the host logs its own failures */ }
}

// Call after a company was archived or deleted. Never throws.
export function revokeKnowledgeCompany(tenantId: string, companyId: string) {
  try { handlers?.company(tenantId, companyId); } catch { /* the host logs its own failures */ }
}
