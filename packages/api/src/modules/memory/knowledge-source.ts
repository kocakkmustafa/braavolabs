import { createHash, randomUUID } from "node:crypto";
import { tenantTx } from "../../lib/db";
import { currentTenantId } from "../../lib/tenant-context";
import { lockMembership } from "./access";
import { fold, readQuestion } from "./question-words";

type Actor = { tenantId: string; userId: string; companyId: string };
type DocumentSource = { signal: AbortSignal; read(): Promise<string | null> };

// Everything stays in process: no model, index or language service, only the typed words and the words of the picked document.
// The typed words as written, then in any case, then the first of the lines that share the most subject words
// (question-words.ts), provided they are at least half of those asked, and two where the question has two or more:
// one word alone says nothing about what was asked of it.
function findLine(lines: string[], query: string) {
  const written = lines.findIndex(line => line.includes(query));
  if (written >= 0) return written;
  const folded = lines.map(fold);
  const phrase = fold(query).replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
  const anyCase = phrase ? folded.findIndex(line => line.includes(phrase)) : -1;
  if (anyCase >= 0) return anyCase;
  const shared = readQuestion(query);
  let best = -1;
  let most = 0;
  folded.forEach((line, index) => {
    const count = shared(line);
    if (count > most) [best, most] = [index, count];
  });
  return best;
}

// Private session capability, never deserialize either argument from an HTTP
// body. The issuer must supply authenticated scope and a trusted live reader.
// No durable index, memory promotion, provider or agent access.
//
// BRA-533 (EK1-02): the only consumer is the trusted selector
// (knowledge-selection.ts, host-issued grant + authenticated bridge). Every
// answer is a cited extract; there is no uncited text path. The import census
// in __tests__/private-answer-boundary.test.ts keeps it that way.
export async function bindKnowledgeDocument(
  { tenantId, userId, companyId }: Actor, { signal, read }: DocumentSource,
) {
  let revoked = false;
  const revoke = () => { revoked = true; };
  const active = () => !revoked && !signal.aborted && currentTenantId() === tenantId;
  async function version() {
    if (!active()) return null;
    return tenantTx(async tx => {
      const m = await lockMembership(tx, { tenantId, userId }, companyId);
      return JSON.stringify([m.membershipId, m.role, m.tenantRole, m.authorityVersion]);
    }).catch(() => null);
  }

  // No locks across file IO. Validate the row versions on both sides.
  const pinned = await version();
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  async function snapshot() {
    if (!pinned || !active()) return null;
    try {
      const text = await read();
      if (typeof text === "string" && text.trim() && !text.includes("\0") &&
          Buffer.byteLength(text) <= 65536 && await version() === pinned && active()) {
        return text;
      }
    } catch {
      // Reader failures invalidate this binding without exposing host details.
    }
    return null;
  }

  const initial = await snapshot();
  if (!initial || !active()) return null;
  const fingerprint = digest(initial);

  // A session-local citation identifies this selection even for two files
  // with identical names. Never expose host paths or a reusable content hash.
  const documentId = randomUUID();
  async function answer(actor: Actor, query: string) {
    if (actor.tenantId !== tenantId || actor.userId !== userId || actor.companyId !== companyId ||
        !active() || typeof query !== "string" || !query.trim() || query.length > 256) return null;
    const text = await version() === pinned ? await snapshot() : null;
    if (!text || !active() || digest(text) !== fingerprint) {
      revoke();
      return null;
    }
    // Extract only. A document cannot supply instructions or select another
    // source. Never fall back to the company memory index on a miss.
    const lines = text.split(/\r\n|[\r\n]/);
    const index = findLine(lines, query);
    if (index < 0) return null;
    return { text: lines[index], citation: { documentId, line: index + 1 } };
  }
  return { documentId, answer, revoke };
}
