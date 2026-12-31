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

// What stands at an apostrophe is not the word: "what's", "don't", "l'adresse", "dell'anno", "Ankara'da". A name such as
// O'Brien stays whole.
const bare = (folded: string) => folded.replace(/\u2019/g, "'")
  .replace(/(?<!\p{L})(?:\p{L}+n't|i'(?:m|d|ll|ve))(?!\p{L})/gu, " ")
  .replace(/(?<!\p{L})(?:[cdjlmnst]|(?:jus|lors|puis)?qu|[cdns]?[aeou]ll|quell|un|dov|cos)'(?=\p{L})/gu, " ")
  .replace(/(?<=\p{L}{2})'\p{L}{1,6}(?!\p{L})/gu, "");

const segmenter = new Intl.Segmenter("und", { granularity: "word" });
function words(folded: string) {
  const found: string[] = [];
  for (const { segment, isWordLike } of segmenter.segment(bare(folded))) {
    if (!isWordLike) continue;
    // Drop the Arabic article and a Korean particle so that both sides agree.
    found.push(segment
      .replace(/^(?:\u0648)?\u0627\u0644(?=\p{Script=Arabic}{2})/u, "")
      .replace(/(?<=\p{Script=Hangul}{2})[\uc740\ub294\uc774\uac00\uc744\ub97c\uc758\uc5d0\ub3c4]$/u, ""));
  }
  return found;
}

// Words that shape a question and say nothing about its subject. A question of two words needs both on the line, so a
// word that is missing here costs an answer; one too many lets a single word answer.
const FILLER = new Set(words(fold(`
  a an and any are about at be been by can could did do does find for from get give had has have how i in is it its know
  me my need of on or our please say should show some tell than that the their then there they this to us want was we were
  what when where whether which who whom whose why will with would you your
  acaba bana bir bu bunun da de goster hakkinda hangi hangisi icin ile kac kaca kacta kadar kim kime kimin lutfen mi midir
  misin mu mudur musun nasil ne neden nedir neler nerede nerededir nereden nereye niye su var ve ver verir yok zaman
  als am an auf bitte das dem den der des die dir ein eine einem einen einer er es für gibt hat haben ich im in ist kann man
  mein meine mich mir mit nach oder sein sind uns unser unsere unserer und vom von wann war warum was welche welchem welchen
  welcher welches wem wen wer werden wie wieso wieviel wieviele wird wo woher wohin wurde zu zum zur
  al como con cual cuales cuando cuanta cuantas cuanto cuantos de del dime donde el en es esta favor hay la las los mi
  nuestra nuestro para por porque que quien quienes se son su un una y
  a au aux avec ce ces combien comment dans des du elle en est et il je le les ma moi mon nos notre nous ou plait pour
  pourquoi quand que quel quelle quelles quels qui sont sur une vos votre vous y
  a as com da das do dos e em favor na no nossa nosso o onde os para por qual quais quando quanta quantas quanto quantos
  que quem sao um uma
  che chi come con cosa dei del della di dove e favore gli i il lo nel nostra nostro per quale quali quando quanta quante
  quanti quanto sono un uno
  в во вы где для до есть и из к как какая какие каким каких какова каково каков какой какое какую когда кому кто куда ли
  мне мы на наш наша о откуда по пожалуйста почему с сколько у что чего это
  ما ماذا متى أين كيف كم من هل هو هي في على إلى عن أن أي هذا هذه لماذا لنا
  的 了 是 在 和 吗 呢 我 我们 你 什么 多少 哪里 哪 哪个 哪些 哪天 几 几点 多久 多长 怎么 怎么样 为什么 谁 何时 请 请问 告诉 有
  は が の を に で と も か お です ます ある あり いくつ いくら いつ 何 何時 だれ 誰 どう どこ どの どれ なぜ なん 教え て ください
  몇 무슨 어느 어떤 얼마 얼마나 얼마인가요 얼마예요 왜 어디 어디인가요 언제 언제인가요 무엇 무엇인가요 뭐 누구 어떻게 인가요 입니다 있나요 알려 주세요 알려주세요
`)));

// Two words that ask for one thing: how much, what time, wie hoch, quelle heure, hangi gün.
const ASKED = new RegExp(`(?<!\\p{L})(?:${[
  "how (?:big|far|high|large|long|many|much|often|old)", "(?:what|which) (?:date|day|kind|month|time|type|year)",
  "wie (?:alt|gross|hoch|lange|oft|viele?|weit)", "welche[mnrs]? (?:art|datum|jahr|monat|tag|uhrzeit)",
  "quelle?s? (?:annee|date|heure|jour|mois|type)", "combien de temps",
  "(?:que|cual) (?:dia|fecha|hora|horas|tipo)", "(?:cuanto|quanto) (?:tempo|tiempo)", "che (?:data|giorno|ora|tipo)",
  "hangi (?:gun|saat|tarih|tur|yil)(?:de|da|te|ta)?", "saat kac(?:ta)?",
].join("|")})(?!\\p{L})`, "gu");

// The tenses of a Turkish verb: kapan-ir, kapan-iyor, kapan-acak, basla-di, basl-iyor, basla-yacak.
const TENSE = /^(\p{L}{3,}?)(?:[aeiu]r|([iu]yor|y?[ae]c[ae]k|[dt][iu]|m[iu]s))(?:l[ae]r|d[iu]r)?$/u;
function sameVerb(a: string, b: string) {
  const [x, y] = [TENSE.exec(a), TENSE.exec(b)];
  // At least one has more than the short ending, which other languages know too (hanger, hangar).
  const stem = (verb: string) => verb.replace(/[aeiu]$/, "");
  return !!x && !!y && stem(x[1]) === stem(y[1]) && !!(x[2] ?? y[2]);
}

// Equal words, the same stem with an ending added, or another tense (numbers only as written).
function sameWord(a: string, b: string) {
  if (a === b || sameVerb(a, b)) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (/^[a-z]{3}$/.test(short) && (long === short + "s" || long === short + "es")) return true;
  const stem = /\p{Script=Hangul}/u.test(short) ? 2 : 4;
  return !/\p{N}/u.test(short) && short.length >= stem && long.length - short.length <= 5 && long.startsWith(short);
}

// The typed words as written, then in any case, then the first of the lines that
// share the most subject words, provided they are at least half of those asked, and two
// where the question has two or more: one word alone says nothing about what was asked of it.
function findLine(lines: string[], query: string) {
  const written = lines.findIndex(line => line.includes(query));
  if (written >= 0) return written;
  const folded = lines.map(fold);
  const phrase = fold(query).replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
  const anyCase = phrase ? folded.findIndex(line => line.includes(phrase)) : -1;
  if (anyCase >= 0) return anyCase;
  const asked = [...new Set(words(phrase.replace(ASKED, " ")))].filter(word => !FILLER.has(word));
  const least = Math.max(Math.min(2, asked.length), asked.length / 2);
  let best = -1;
  let most = 0;
  folded.forEach((line, index) => {
    const present = words(line);
    const shared = asked.filter(word => present.some(other => sameWord(word, other))).length;
    if (shared > most && shared >= least) [best, most] = [index, shared];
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
