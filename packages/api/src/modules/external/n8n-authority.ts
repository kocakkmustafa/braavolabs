// No trusted mapping from an external connection to a guarded run tool exists
// yet. Only a server-side issuer can supply and revalidate this revision.
// Preferences, request fields and environment switches cannot enable dispatch.
export interface ControlScope {
  tenantId: string;
  companyId: string;
  approvalId: string;
  runId: string;
  runStepId: string;
  connectionId: string;
  action: string;
  targetId: string;
}
export async function currentN8nAuthority(_scope: ControlScope): Promise<{
  userId: string;
  revision: string;
} | null> {
  return null;
}
