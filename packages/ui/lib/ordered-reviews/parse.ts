// EKP-08 w: what the server sends about an ordered review (platform docs/ordered-review.md).
// The web page (lib/ordered-reviews/parse.ts) and the phone (lib/orderedReviewParse.ts) carry the same file.
// Anything unexpected throws: a card with a missing part is never shown as if it were whole.

export type ReviewState = "waiting" | "approved" | "rejected" | "used" | "expired";
/** One value: its text, how long it really is, and the digest of the whole of it (none where a part of it is hidden). */
export interface Shown { text: string; length: number; cut: boolean; redacted: boolean; sha256: string | null }
export interface Person { userId: string | null; name: string | null }
export interface ReviewRow {
  runId: string; stepIndex: number; position: number; reviewerCount: number; stepName: string | null;
  pipelineName: string; companyName: string; runStatus: string; expiresAt: string | null; myTurn: boolean; requester: boolean;
}
export interface ReviewCard {
  runId: string; stepIndex: number; position: number; reviewerCount: number; attempt: number;
  step: { name: string; agentRole: string; config: unknown };
  agent: Record<string, unknown>;
  companyName: string; inputFrom: string[]; input: Shown; memory: Array<Shown & { key: string }>;
  models: { mode: string | null; autoSelection: boolean; localEngine: boolean; ownerProviders: string[];
    providers: Array<{ provider: string; model: string; endpoint: string | null }> };
  connectors: Array<{ name: string; title: string; description: string; server: string; parameters: Shown }>;
  earlierAttempts: Array<{ endedAt: string | null; tools: Array<{ name: string; status: string }> }>;
  requester: Person;
  reviewers: Array<Person & { decision: "APPROVED" | "REJECTED" | null; at: string | null }>;
}
export interface ReviewView extends ReviewCard {
  runStatus: string; state: ReviewState; outdated: boolean; changed: boolean; myTurn: boolean; expiresAt: string | null;
}

export class ReviewShapeError extends Error {
  constructor(what: string) { super(`Unexpected ordered review: ${what}`); this.name = "ReviewShapeError"; }
}
type Obj = Record<string, unknown>;
const fail = (what: string): never => { throw new ReviewShapeError(what); };
const obj = (v: unknown, what: string): Obj => v && typeof v === "object" && !Array.isArray(v) ? v as Obj : fail(what);
const str = (o: Obj, k: string): string => typeof o[k] === "string" ? o[k] as string : fail(k);
const maybe = (o: Obj, k: string): string | null => o[k] === null ? null : str(o, k);
const flag = (o: Obj, k: string): boolean => typeof o[k] === "boolean" ? o[k] as boolean : fail(k);
const count = (o: Obj, k: string): number => Number.isSafeInteger(o[k]) && (o[k] as number) >= 0 ? o[k] as number : fail(k);
const list = <T>(o: Obj, k: string, each: (v: Obj) => T): T[] => Array.isArray(o[k]) ? (o[k] as unknown[]).map(v => each(obj(v, k))) : fail(k);
const time = (o: Obj, k: string): string | null => {
  const v = maybe(o, k);
  return v === null || Number.isFinite(Date.parse(v)) ? v : fail(k);
};

function shown(v: unknown, what: string): Shown {
  const o = obj(v, what);
  const out = { text: str(o, "text"), length: count(o, "length"), cut: flag(o, "cut"), redacted: flag(o, "redacted"), sha256: maybe(o, "sha256") };
  if ((out.sha256 === null ? !out.redacted : !/^[a-f0-9]{64}$/.test(out.sha256)) || (out.cut ? out.text.length >= out.length : out.text.length !== out.length)) fail(what);
  return out;
}
const texts = (o: Obj, k: string): string[] => {
  const v = o[k];
  return Array.isArray(v) && v.every(s => typeof s === "string") ? v as string[] : fail(k);
};
const person = (o: Obj): Person => ({ userId: maybe(o, "userId"), name: maybe(o, "name") });

export function parseReviewList(raw: unknown): { items: ReviewRow[]; more: boolean } {
  const o = obj(raw, "list");
  return { more: flag(o, "more"), items: list(o, "items", r => ({
    runId: str(r, "runId"), stepIndex: count(r, "stepIndex"), position: count(r, "position"), reviewerCount: count(r, "reviewerCount"),
    stepName: maybe(r, "stepName"), pipelineName: str(r, "pipelineName"), companyName: str(r, "companyName"), runStatus: str(r, "runStatus"),
    expiresAt: time(r, "expiresAt"), myTurn: flag(r, "myTurn"), requester: flag(r, "requester") })) };
}

export function parseReviewCard(raw: unknown): ReviewCard {
  const o = obj(raw, "card"), step = obj(o.step, "step"), models = obj(o.models, "models");
  const card: ReviewCard = {
    runId: str(o, "runId"), stepIndex: count(o, "stepIndex"), position: count(o, "position"), reviewerCount: count(o, "reviewerCount"),
    attempt: count(o, "attempt"),
    step: { name: str(step, "name"), agentRole: str(step, "agentRole"), config: step.config ?? null },
    agent: obj(o.agent, "agent"), companyName: str(o, "companyName"), inputFrom: texts(o, "inputFrom"), input: shown(o.input, "input"),
    memory: list(o, "memory", m => ({ key: str(m, "key"), ...shown(m, "memory") })),
    models: { mode: maybe(models, "mode"), autoSelection: flag(models, "autoSelection"), localEngine: flag(models, "localEngine"), ownerProviders: texts(models, "ownerProviders"),
      providers: list(models, "providers", p => ({ provider: str(p, "provider"), model: str(p, "model"), endpoint: maybe(p, "endpoint") })) },
    connectors: list(o, "connectors", c => ({ name: str(c, "name"), title: str(c, "title"), description: str(c, "description"), server: str(c, "server"), parameters: shown(c.parameters, "parameters") })),
    earlierAttempts: list(o, "earlierAttempts", a => ({ endedAt: time(a, "endedAt"),
      tools: list(a, "tools", t => ({ name: str(t, "name"), status: str(t, "status") })) })),
    requester: person(obj(o.requester, "requester")),
    reviewers: list(o, "reviewers", r => ({ ...person(r), at: time(r, "at"),
      decision: r.decision === null || r.decision === "APPROVED" || r.decision === "REJECTED" ? r.decision : fail("decision") })),
  };
  if (card.reviewers.length !== card.reviewerCount || card.reviewerCount < 1 || card.position > card.reviewerCount) fail("reviewers");
  return card;
}

const STATES: readonly string[] = ["waiting", "approved", "rejected", "used", "expired"];
export function parseReviewView(raw: unknown): ReviewView {
  const o = obj(raw, "view"), state = str(o, "state");
  if (!STATES.includes(state)) fail("state");
  return { ...parseReviewCard(raw), runStatus: str(o, "runStatus"), state: state as ReviewState, outdated: flag(o, "outdated"), changed: flag(o, "changed"),
    myTurn: flag(o, "myTurn"), expiresAt: time(o, "expiresAt") };
}

/** Signatures given so far. */
export const signedCount = (reviewers: ReviewCard["reviewers"]) => reviewers.filter(r => r.decision !== null).length;
/** The agent's fields other than its instructions and tools, as short lines. */
export const agentFacts = (agent: Record<string, unknown>) => Object.entries(agent)
  .filter(([k, v]) => k !== "systemPrompt" && k !== "tools" && k !== "id" && v !== null && v !== undefined)
  .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
export const asText = (v: unknown) => typeof v === "string" ? v : JSON.stringify(v ?? null, null, 2);
