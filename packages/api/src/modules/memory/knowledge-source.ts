import { createHash, randomUUID } from "node:crypto";
import { tenantTx } from "../../lib/db";
import { currentTenantId } from "../../lib/tenant-context";
import { lockMembership } from "./access";

type Actor = { tenantId: string; userId: string; companyId: string };
type DocumentSource = { signal: AbortSignal; read(): Promise<string | null> };

// Matching a question to a line. Everything stays in process: no model, index or
// language service, only the typed words and the words of the picked document.

// Letters compare without case, Latin accents (also the dotted and dotless i)
// or Arabic vowel marks.
const fold = (text: string) => text
  .replace(/[\u0130\u0131]/g, "i").toUpperCase().toLowerCase().replace(/\u03c2/g, "\u03c3")
  .normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC")
  .replace(/[\u0640\u064b-\u065f\u0670]/g, "");

const segmenter = new Intl.Segmenter("und", { granularity: "word" });
function words(folded: string) {
  const found: string[] = [];
  for (const { segment, isWordLike } of segmenter.segment(folded)) {
    if (!isWordLike) continue;
    // Drop the Arabic article and a Korean particle so that both sides agree.
    found.push(segment
      .replace(/^(?:\u0648)?\u0627\u0644(?=\p{Script=Arabic}{2})/u, "")
      .replace(/(?<=\p{Script=Hangul}{2})[\uc740\ub294\uc774\uac00\uc744\ub97c\uc758\uc5d0\ub3c4]$/u, ""));
  }
  return found;
}

// Words that shape a question and say nothing about its subject.
const FILLER = new Set(words(fold(`
  a an and are about at be by can could did do does for from give has have how i in is it its me my of on or
  our please say show should tell that the there this to was we what when where which who why will with would you your
  acaba bana bir bu da de hakkinda hangi icin ile kac kadar kim lutfen mi mu nasil ne neden nedir nerede su var ve yok zaman
  als am an auf bitte das dem den der des die ein eine einen er es für gibt im in ist mit nach oder sind und vom von wann was
  welche welcher wer wie wieviel wo zu zum zur
  al como con cual cuando cuanto de del dime donde el en es esta la las los para por porque que quien se son su un una y
  au aux avec ce ces combien comment dans des du elle en est et il je le les moi nous ou pour pourquoi quand que quel quelle
  qui sont sur une vous
  a as com da das do dos e em o onde os para qual quando quanto que quem sao um uma
  che chi come con cosa dei del della di dove e gli il lo nel per quale quando quanto sono un uno
  в во где для и из как какая какие какой когда кто на о по почему с сколько что это у
  ما ماذا متى أين كيف كم من هل هو هي في على إلى عن أن هذا هذه
  的 了 是 在 和 吗 呢 什么 多少 哪里 哪 怎么 怎么样 谁 何时 请 有
  は が の を に で と も か です ます ある あり どこ いつ 何 だれ 誰 いくら どう
  얼마 얼마인가요 얼마예요 어디 어디인가요 언제 무엇 뭐 누구 어떻게 인가요 입니다 있나요
`)));

// Equal words, or the same stem with an ending added (numbers only as written).
function sameWord(a: string, b: string) {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  const stem = /\p{Script=Hangul}/u.test(short) ? 2 : 4;
  return !/\p{N}/u.test(short) && short.length >= stem && long.length - short.length <= 5 && long.startsWith(short);
}

// The typed words as written, then in any case, then the first of the lines that
// share the most subject words, provided they are at least half of those asked.
function findLine(lines: string[], query: string) {
  const written = lines.findIndex(line => line.includes(query));
  if (written >= 0) return written;
  const folded = lines.map(fold);
  const phrase = fold(query).replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
  const anyCase = phrase ? folded.findIndex(line => line.includes(phrase)) : -1;
  if (anyCase >= 0) return anyCase;
  const asked = [...new Set(words(phrase))].filter(word => !FILLER.has(word));
  let best = -1;
  let most = 0;
  folded.forEach((line, index) => {
    const present = words(line);
    const shared = asked.filter(word => present.some(other => sameWord(word, other))).length;
    if (shared > most && shared * 2 >= asked.length) [best, most] = [index, shared];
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
