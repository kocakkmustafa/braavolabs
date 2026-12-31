import { exact, isId, isStamp, isText, isType, type Entry } from "./shape";

/** How long the server lets a person decide about the text it showed (api: modules/memory/consent.ts). */
export const REVIEW_MS = 300_000;
const NORMAL = "memory-consent.v1";
const REPLACEMENT = "memory-replacement.v1";

export type Decision = "APPROVE" | "REJECT";
/** What the server gave out for exactly this text; it goes back as it came. */
export type Proof = { version: string; review: string; expiresAtMs: number };
export type Review = { item: Entry; proof: Proof; /** Milliseconds from the answer until it is too late. */ leftMs: number };

/** `parent`: the saved entry a correction would replace. A preview of anything else is refused. */
export function parseReview(raw: unknown, expected: { id: string; companyId: string; parent?: Entry }): Review {
  const { id, companyId, parent } = expected;
  const version = parent ? REPLACEMENT : NORMAL;
  const bad = () => new Error("Unexpected memory review");
  if (!exact(raw, ["version", "serverNowMs", "expiresAtMs", "review", "item", ...(parent ? ["replaces"] : [])]) || raw.version !== version ||
      typeof raw.review !== "string" || !/^[a-f0-9]{64}$/.test(raw.review) || !Number.isSafeInteger(raw.serverNowMs) || !Number.isSafeInteger(raw.expiresAtMs)) throw bad();
  const leftMs = (raw.expiresAtMs as number) - (raw.serverNowMs as number);
  const { item, replaces } = raw;
  if (leftMs <= 0 || leftMs > REVIEW_MS || !exact(item, ["id", "companyId", "type", "content", "confidence", "updatedAt"]) ||
      item.id !== id || !isId(item.id) || item.companyId !== companyId || !isType(item.type) || !isText(item.content) || !isStamp(item.updatedAt) ||
      typeof item.confidence !== "number" || !(item.confidence >= 0 && item.confidence <= 1)) throw bad();
  if (parent && (!exact(replaces, ["id", "updatedAt"]) || replaces.id !== parent.id || replaces.updatedAt !== parent.updatedAt ||
      item.type !== parent.type || item.content === parent.content)) throw bad();
  return { item: { id: item.id, type: item.type, content: item.content, updatedAt: item.updatedAt },
    proof: { version, review: raw.review, expiresAtMs: raw.expiresAtMs as number }, leftMs };
}

export function checkDecision(raw: unknown, id: string, proof: Proof, decision: Decision): void {
  if (!exact(raw, ["version", "id", "status"]) || raw.version !== proof.version || raw.id !== id ||
      raw.status !== (decision === "APPROVE" ? "APPROVED" : "DEPRECATED")) throw new Error("Unexpected memory decision");
}
