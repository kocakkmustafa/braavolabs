// Matching a question to a line. Everything stays in process: no model, index or
// language service, only the typed words and the words of the picked document.

// Letters compare without case, Latin accents (also the dotted and dotless i)
// or Arabic vowel marks.
const lower = (text: string) => text
  .replace(/[\u0130\u0131]/g, "i").toUpperCase().toLowerCase().replace(/\u03c2/g, "\u03c3").normalize("NFC");
const fold = (text: string) => lower(text)
  .normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC")
  .replace(/[\u0640\u064b-\u065f\u0670]/g, "");

const segmenter = new Intl.Segmenter("und", { granularity: "word" });
const segments = (text: string) => [...segmenter.segment(text)].filter(part => part.isWordLike).map(part => part.segment);
// Drop the Arabic article and a Korean particle so that both sides agree.
const bare = (word: string) => word
  .replace(/^(?:\u0648)?\u0627\u0644(?=\p{Script=Arabic}{2})/u, "")
  .replace(/(?<=\p{Script=Hangul}{2})[\uc740\ub294\uc774\uac00\uc744\ub97c\uc758\uc5d0\ub3c4]$/u, "");
const words = (folded: string) => segments(folded).map(bare);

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

// The same words by language, to tell how sure an answer is: first those that ask,
// then the others. A spelling without accents is listed only where it is no other
// word ("su" is water, "şu" is that). A word missing here makes an answer less
// sure, it never hides one. Left out on purpose, because they part two lines: with,
// from, to, in, on, his, her and the like in each language, and the Turkish "o" ("O blok").
const LANGUAGES = [
  [`how many much what when where which who whose why`,
    `a an and are about any at be been can could did do does for give had has have i is it its me my of or our please say
    should show tell that the their there these they this those was we were will would you your`],
  [`hangi kaç kac kaçı kaçta kacta kaçıncı kim kimin kimde kimdir nasıl ne neden nedir nerde nerede nereden neresi nereye niçin niye`,
    `acaba bana ben bir biz bizim bu da de hakkında için icin kadar lütfen lutfen mı mi mu mü şu var ve yok zaman`],
  [`wann warum was welche welchen welcher welches wem wen wer wessen wie wieviel wieviele wo woher wohin`,
    `als am bitte das dem den der des dich die du ein eine einem einen einer er es für gab gibt haben habe hat hatte ich
    ihr im ist man mein meine mir muss oder sie sind und unser unsere viel viele war waren wir`],
  [`cómo como cuál cual cuáles cuales cuándo cuando cuánta cuanta cuántas cuantas cuánto cuanto cuántos cuantos dónde donde qué que
    quién quien quiénes quienes`,
    `a al de del dime el en era es está esta están estan fue ha hay la las lo los me mi mis nuestra nuestro por porque
    se son su sus tiene tu un una y`],
  [`combien comment où ou pourquoi quand quel quelle quelles quels qui quoi`,
    `a à au aux avons ce ces dans de des du elle en est et était il ils je la le les ma mes moi mon nos notre nous on que
    son sont t un une vous y`],
  [`como onde qual quais quando quanta quantas quanto quantos que quem`,
    `a à as ao da das de do dos e é em está estão foi há meu minha na no nas nos o os por são sao se seu sua tem um uma`],
  [`che chi come cosa dove dov quale quali quando quant quanta quante quanti quanto`,
    `a al alla c dei del della di e è era gli ha ho i il in la le lo mi mia mio nel nella nostro si sono un una uno`],
  ["где зачем как какая какие какого какое какой какую когда кого кому кто куда откуда почему сколько чей что",
    "в во для и ли мне мой моя нам наш наша о по у это"],
  ["أين كم كيف لماذا ما ماذا متى من هل", "أن عن في هذا هذه هو هي"],
  ["什么 何时 几 哪 哪个 哪里 哪儿 多少 多久 怎么 怎么样 谁 时候", "了 会 呢 吗 和 在 是 有 的 请"],
  ["いくら いくつ いつ だれ どう どこ どの なに なん 何 誰", "あり ある あります か が した た です で と に の は ます も を"],
  ["누가 누구 몇 무엇 무엇인가요 무엇입니까 뭐 뭐예요 어느 어디 어디예요 어디인가요 어떻게 언제 언제예요 언제인가요 얼마 얼마예요 얼마인가요",
    "인가요 입니다 입니까 있나요 있습니까"],
].map(([asking, others]) => ({ asking: new Set(words(lower(asking!))), all: new Set(words(lower(`${asking} ${others}`))) }));

// Equal words, or the same stem with an ending added (numbers only as written).
function sameWord(a: string, b: string) {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  const stem = /\p{Script=Hangul}/u.test(short) ? 2 : 4;
  return !/\p{N}/u.test(short) && short.length >= stem && long.length - short.length <= 5 && long.startsWith(short);
}

// The part of a word that carries it: "l'eau" is "eau", "Can'ın" is "Can".
const core = (word: string) => word.split(/['\u2019]/).reduce((a, b) => b.length > a.length ? b : a);

// The words a line has to hold before it is a sure answer: all but the question
// words of the language the question is written in. That language is the one with
// the most words here (among equals only what all of them share is left out), and it
// counts only when one of them asks: "Su dahil mi?" has
// two Spanish words and none that asks in Spanish, so every word stays. "IT" or "A"
// in capitals is a name, and what follows an English article is a thing: "the
// will", "a can".
function subject(query: string) {
  const mixed = /\p{Ll}/u.test(query);
  const typed = segments(query).map(core).map((word, i, all) => ({
    word, plain: bare(lower(word)),
    name: (mixed && /^[\p{Lu}\p{N}]+$/u.test(word) && word !== "I") ||
      (/^(?:the|an?)$/i.test(all[i - 1] ?? "") && LANGUAGES[0]!.all.has(lower(word))),
  }));
  const open = typed.filter(t => !t.name);
  const counts = LANGUAGES.map(({ all }) => open.filter(t => all.has(t.plain)).length);
  const most = Math.max(...counts);
  const spoken = LANGUAGES.filter((_, i) => counts[i] === most);
  const known = spoken.some(({ asking }) => open.some(t => asking.has(t.plain)));
  return [...new Set(typed
    .filter(t => t.name || !known || !spoken.every(({ all }) => all.has(t.plain)))
    .map(t => bare(fold(t.word))))];
}

// The typed words as written, then in any case, then the first of the lines that
// share the most subject words, provided they are at least half of those asked;
// among equals a line that holds every word that matters goes first.
// `sure`: the line holds all of them and no other line does.
export function findLine(lines: string[], query: string): { index: number; sure: boolean } | null {
  const folded = lines.map(fold);
  const needed = subject(query);
  const parts = folded.map(segments);
  const full = parts.map(line => {
    const present = line.map(word => bare(core(word)));
    // A small word only as written: "with" is not "without".
    const same = (a: string, b: string) => a === b || (!FILLER.has(a) && !FILLER.has(b) && sameWord(a, b));
    return needed.length > 0 && needed.every(word => present.some(other => same(word, other)));
  });
  const answer = (index: number) => ({ index, sure: full[index]! && full.filter(Boolean).length === 1 });

  const written = lines.findIndex(line => line.includes(query));
  if (written >= 0) return answer(written);
  const phrase = fold(query).replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
  const anyCase = phrase ? folded.findIndex(line => line.includes(phrase)) : -1;
  if (anyCase >= 0) return answer(anyCase);

  const asked = [...new Set(words(phrase))].filter(word => !FILLER.has(word));
  let best = -1;
  let most = 0;
  parts.forEach((line, index) => {
    const present = line.map(bare);
    const shared = asked.filter(word => present.some(other => sameWord(word, other))).length;
    if (shared === 0 || shared * 2 < asked.length) return;
    if (shared > most || (shared === most && full[index] && !full[best])) [best, most] = [index, shared];
  });
  return best < 0 ? null : answer(best);
}
