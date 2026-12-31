/** SOH-06: nothing is kept without a yes. The yes is asked here, and it is good for one entry and five minutes. */
import { exact, isType, sendable, type MemoryType } from "./shape";

const version = "memory-capture.v1";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const RUN_ORIGINS = ["store_memory", "generate_brand_voice", "generate_icp", "handoff"] as const;
export type RunOrigin = (typeof RUN_ORIGINS)[number];
export type Ask = Readonly<{ origin: RunOrigin; type: MemoryType }>;

const STATES = ["NONE", "ACCEPT", "REJECT", "REVOKE", "USED", "EXPIRED"] as const;
export type Consent = Readonly<{ revision: string | null; state: (typeof STATES)[number]; expiresAtMs: number }>;

type Scope = { companyId: string; type: MemoryType } & ({ origin: "manual" } | { origin: RunOrigin; runId: string });
export type ConsentRequest = { version: typeof version } & Scope & (
  | { action: "STATUS" }
  | { action: "ACCEPT"; confirmed: true; revision: string | null; candidate?: { content: string } }
  | { action: "REJECT" | "REVOKE"; confirmed: true; revision: string | null });
export type CapturePort = Readonly<{
  consent(body: ConsentRequest, signal: AbortSignal): Promise<unknown>;
  store(body: { companyId: string; type: MemoryType; content: string; captureRevision: string }, signal: AbortSignal): Promise<unknown>;
}>;

export function parseConsent(raw: unknown): Consent {
  if (!exact(raw, ["version", "revision", "expiresAtMs", "state"]) || raw.version !== version || !STATES.includes(raw.state as Consent["state"]) ||
      !Number.isSafeInteger(raw.expiresAtMs) || (raw.revision === null ? raw.state !== "NONE" : typeof raw.revision !== "string" || !UUID.test(raw.revision))) {
    throw new Error("Unexpected answer about consent");
  }
  return { revision: raw.revision as string | null, state: raw.state as Consent["state"], expiresAtMs: raw.expiresAtMs as number };
}

type RunScope = { companyId: string; runId: string; ask: Ask };
const runScope = ({ companyId, runId, ask }: RunScope) => ({ version, companyId, runId, origin: ask.origin, type: ask.type } as const);

export const readConsent = async (port: Pick<CapturePort, "consent">, scope: RunScope, signal: AbortSignal) =>
  parseConsent(await port.consent({ ...runScope(scope), action: "STATUS" }, signal));

/** The answer of a person to one question of a run. It is bound to what they saw: if that has changed, the server refuses it. */
export async function answerConsent(port: Pick<CapturePort, "consent">, scope: RunScope, seen: Consent, allow: boolean, signal: AbortSignal) {
  const answer = parseConsent(await port.consent({ ...runScope(scope), action: allow ? "ACCEPT" : "REVOKE", confirmed: true, revision: seen.revision }, signal));
  if (answer.state !== (allow ? "ACCEPT" : "REVOKE")) throw new Error("Unexpected answer about consent");
  return answer;
}

/**
 * Keeps a text a person has written and said yes to. The yes covers exactly this text, so the text is never changed on the way.
 * It becomes a waiting entry: agents get it only after the review.
 */
export async function writeMemory(port: CapturePort, { companyId, type, content }: { companyId: string; type: MemoryType; content: string },
  confirmed: boolean, signal: AbortSignal): Promise<void> {
  if (confirmed !== true || !isType(type) || !sendable(content)) throw new Error("Nothing was confirmed");
  const scope = { version, companyId, origin: "manual", type } as const;
  const before = parseConsent(await port.consent({ ...scope, action: "STATUS" }, signal));
  signal.throwIfAborted();
  const yes = parseConsent(await port.consent({ ...scope, action: "ACCEPT", confirmed: true, revision: before.revision, candidate: { content } }, signal));
  signal.throwIfAborted();
  if (yes.state !== "ACCEPT" || !yes.revision) throw new Error("Unexpected answer about consent");
  const stored = await port.store({ companyId, type, content, captureRevision: yes.revision }, signal);
  if (!exact(stored, ["memoryId", "type", "status"]) || stored.type !== type || stored.status !== "CANDIDATE") throw new Error("Unexpected answer to a new entry");
}
