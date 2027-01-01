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

// The same words by language, to tell how sure an answer is: those that ask, others,
// and those that only tell the language. The last ones part two lines ("with" and
// "without", "from" and "to", the Turkish "o" in "O blok") and have to stand on the
// line. A spelling without accents is listed only where it is no other word ("su" is
// water, "şu" is that). The fourth list is the articles that stand before an apostrophe. A word missing here makes an answer less sure, it never hides one.
export const LANGUAGES = [
  [`how many much what when where which who whose why`,
    `a an and are about any at be been can could did do does for give had has have i is it its me my of or our please say
    should show tell that the their there these they this those was we were will would you your`,
    `as by from he her his if in on she so to with`],
  [`hangi kaç kac kaçı kaçta kacta kaçıncı kim kimin kimde kimdir nasıl ne neden nedir nerde nerede nereden neresi nereye niçin niye`,
    `acaba bana ben bir biz bizim bu da de hakkında için icin kadar lütfen lutfen mı mi mu mü şu var ve yok zaman`,
    `daha en her ile o sen siz`],
  [`wann warum was welche welchen welcher welches wem wen wer wessen wie wieviel wieviele wo woher wohin`,
    `als am bitte das dem den der des dich die du ein eine einem einen einer er es für gab gibt haben habe hat hatte ich
    ihr im ist man mein meine mir muss oder sie sind und unser unsere viel viele war waren wir`,
    `an auf bei in mit nach nicht vom von zu zum zur`],
  [`cómo como cuál cual cuáles cuales cuándo cuando cuánta cuanta cuántas cuantas cuánto cuanto cuántos cuantos dónde donde qué que
    quién quien quiénes quienes`,
    `a al de del dime el en era es está esta están estan fue ha hay la las lo los me mis nuestra nuestro por porque
    se son su sus tiene tu un una y`, `con no para si sin`],
  [`combien comment où ou pourquoi quand quel quelle quelles quels qui quoi`,
    `a à au aux avons ce ces dans de des du elle en est et était il ils je la le les ma mes moi mon nos notre nous on que
    son sont un une vous y`, `avec pas pour sans se sur`, `c d j l m n qu s t`],
  [`como onde qual quais quando quanta quantas quanto quantos que quem`,
    `a à as ao da das de do dos e é em está estão foi há meu minha na no nas nos o os por são sao se seu sua tem um uma`,
    `com para sem`, `d`],
  [`che chi come cosa dove dov quale quali quando quant quanta quante quanti quanto`,
    `a al alla dei del della di e è era gli ha ho i il la le lo mia mio nel nella nostro si sono un una uno`,
    `con da in non per`, `all d dell l nell un`],
  ["где зачем как какая какие какого какое какой какую когда кого кому кто куда откуда почему сколько чей что",
    "в во для и ли мне мой моя нам наш наша о по у это", "до из к на не от с"],
  ["أين كم كيف لماذا ما ماذا متى من هل", "أن عن في هذا هذه هو هي", "إلى على لا"],
  ["什么 何时 几 哪 哪个 哪里 哪儿 多少 多久 怎么 怎么样 谁 时候", "了 会 呢 吗 和 在 是 有 的 请", "不"],
  ["いくら いくつ いつ だれ どう どこ どの なに なん 何 誰", "あり ある あります か が した た です で と に の は ます も を", "まで から"],
  ["누가 누구 몇 무엇 무엇인가요 무엇입니까 뭐 뭐예요 어느 어디 어디예요 어디인가요 어떻게 언제 언제예요 언제인가요 얼마 얼마예요 얼마인가요",
    "인가요 입니다 입니까 있나요 있습니까", ""],
].map(row => {
  const [asking, others, telling, articles] = row.map(list => words(lower(list)));
  return { asking: new Set(asking), dropped: new Set([...asking!, ...others!]), all: new Set([...asking!, ...others!, ...telling!]),
    articles: new Set(articles) };
});
// They ask in one language and are a thing or a name in another ("Kim's birthday"):
// alone they do not tell the language.
const ALSO_NAMES = new Set(["come", "comment", "como", "dove", "kim"]);

// Equal words, or the same stem with an ending added (numbers only as written).
function sameWord(a: string, b: string) {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  const stem = /\p{Script=Hangul}/u.test(short) ? 2 : 4;
  return !/\p{N}/u.test(short) && short.length >= stem && long.length - short.length <= 5 && long.startsWith(short);
}

// What a word with an apostrophe says: "l'eau" is "eau", "TV'nin" is "TV". The part in
// front is left out only when all of it is an article of the language of the question and
// a vowel follows, a part behind only when all of it is an ending and what stands before
// it is an article nowhere. Everything else counts ("C'deki", "Dell'inki": both parts).
const LIKE_ARTICLE = /^(?:[cdjlmnst]|qu|(?:a|co|da|de|ne|su)ll|un|quest)$/i;
const ENDING = /^(?:s|t|re|ve|ll|d|m|n?[iu]n|n?[dt][ae]n?|[ny]?[aeiu]|y?l[ae]|l[ae]r(?:[aei]|in|[dt][ae]n?)?|[dt][iu]r|s[iu])$/;
// An ending is in small letters, or all of the word is in capitals: "O'Lara" is a name.
const isEnding = (part: string, word: string) => ENDING.test(fold(part)) && !(/^\p{Lu}/u.test(part) && /\p{Ll}/u.test(word));
// So is an article, but for the first word of a text: "D'Angelo" is a name.
function core(word: string, first: boolean, articles: ReadonlySet<string>) {
  const parts = word.split(/['\u2019]/);
  if (parts.length === 1) return parts;
  if (!LIKE_ARTICLE.test(parts[0]!)) return parts.filter((part, i) => i === 0 || !isEnding(part, word));
  const article = articles.has(first && /^\p{Ll}/u.test(parts[1]!) ? lower(parts[0]!) : parts[0]!);
  return article && /^[aeiouh\u0153\u00e6]/.test(fold(parts[1]!)) ? parts.slice(1) : parts;
}
// `tied`: it stood in a word with an apostrophe.
type Token = { typed: string; plain: string; folded: string; tied: boolean };
// An ending behind a number is a word of its own to the segmenter: "3'te" is "3".
const tokens = (text: string, articles: ReadonlySet<string>): Token[] => segments(text
  .replace(/(?<=\p{N})['\u2019](\p{L}+)/gu, (_, end: string) => ENDING.test(fold(end)) ? "" : ` ${end}`))
  .flatMap((word, i) => core(word, i === 0, articles)
    .map(typed => ({ typed, plain: bare(lower(typed)), folded: bare(fold(typed)), tied: /['\u2019]/.test(word) })));

const ONE_LETTER = /^[\p{Script=Latin}\p{Script=Cyrillic}]$/u;

// One word of the question, and whether the word at `at` of a line is that word.
type Needed = { folded: string; stands(line: Token[], at: number): boolean };

// The words a line has to hold before it is a sure answer: all but the question
// words of the language the question is written in. That language is the one with
// the most words here (of equals only what all of them drop is left out), and it
// counts only when one of them asks: "Su dahil mi?" has a Spanish word and none that
// asks, so every word stays. "IT" or "A" in capitals, a part with a capital in a word
// with an apostrophe ("dell'Una") and a last single letter ("gate
// a") are names, and what follows an English article is a thing: "the will", "a can".
// `articles`: those of that language, to read the lines in the same way.
function subject(query: string): { needed: Needed[]; articles: ReadonlySet<string> } {
  const mixed = /\p{Ll}/u.test(query);
  const read = (articles: ReadonlySet<string>) => tokens(query, articles).map((token, i, words) => ({
    ...token,
    name: (mixed && token.typed !== "I" && (/^[\p{Lu}\p{N}]+$/u.test(token.typed) || (i > 0 && token.tied && /^\p{Lu}/u.test(token.typed)))) ||
      (i === words.length - 1 && ONE_LETTER.test(token.typed)) ||
      (/^(?:the|an?)$/i.test(words[i - 1]?.typed ?? "") && LANGUAGES[0]!.all.has(token.plain)),
  }));
  const open = read(new Set()).filter(t => !t.name);
  const counts = LANGUAGES.map(({ all }) => open.filter(t => all.has(t.plain)).length);
  const most = Math.max(...counts);
  const spoken = LANGUAGES.filter((_, i) => counts[i] === most);
  const known = spoken.some(({ asking }) => open.some(t => asking.has(t.plain) && (most > 1 || !ALSO_NAMES.has(t.plain))));
  const articles = new Set(known ? [...spoken[0]!.articles].filter(word => spoken.every(row => row.articles.has(word))) : []);
  const all = read(articles);
  // One letter is a small word only where it stands alone behind another small word: "do
  // I", "is a". In "plan I", "plan a cost" and "a's" it is a name; "I" is a word in English only.
  const english = spoken.includes(LANGUAGES[0]!);
  const letter = (t: Token, before?: Token) => ONE_LETTER.test(t.typed) && ((t.typed === "I" ? !english : t.tied) ||
    (!!before && !LANGUAGES.some(row => row.all.has(before.plain))));
  const needed = all.filter((t, i) => t.name || !known || letter(t, all[i - 1]) || !spoken.every(({ dropped }) => dropped.has(t.plain)));

  return { articles, needed: needed.map((token, i) => {
    const { typed, plain, folded, name } = token;
    // Right behind another word that matters it belongs to that one: "plan a cost" is not "a cost".
    const follows = i > 0 && all[all.indexOf(token) - 1] === needed[i - 1];
    // A name in capitals is not the small word on the line: "Block B has a lift" does not hold "A".
    const same = (token: Token) => name && /\p{Lu}/u.test(typed) ? token.typed === typed : token.plain === plain;
    const tiny = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{N}]{1,2}$/u.test(typed);
    // One letter, a short number or a tiny small word stands on many lines by chance ("Block B
    // has a lift"): it counts only beside the same word as in the question.
    if (tiny && (typed.length === 1 || /^\p{N}+$/u.test(typed) || spoken.some(({ all }) => all.has(plain)))) {
      const beside = (line: Token[], at: number, word?: Token) => !!word && !!line[at] && sameWord(word.folded, line[at].folded);
      return { folded, stands: (line, at) => same(line[at]!) &&
        (beside(line, at - 1, needed[i - 1]) || (!follows && beside(line, at + 1, needed[i + 1]))) };
    }
    // Two letters and small words only as typed: "su" is not "şu", "US" is not "us", "with" is not "without".
    if (tiny || FILLER.has(folded)) return { folded, stands: (line, at) => same(line[at]!) };
    return { folded, stands: (line, at) => !FILLER.has(line[at]!.folded) && sameWord(folded, line[at]!.folded) };
  }) };
}

// The typed words as written, then in any case, then the first of the lines that
// share the most subject words, provided they are at least half of those asked;
// among equals a line that holds every word that matters goes first.
// `sure`: the line holds all of them and no other line does.
export function findLine(lines: string[], query: string): { index: number; sure: boolean } | null {
  const folded = lines.map(fold);
  const { needed, articles } = subject(query);
  const full = folded.map((text, i) => {
    // Two first letters are enough to pass most lines by.
    if (needed.length === 0 || !needed.every(word => text.includes(word.folded.slice(0, 2)))) return false;
    const line = tokens(lines[i]!, articles);
    return needed.every(word => line.some((_, at) => word.stands(line, at)));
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
  folded.forEach((line, index) => {
    const present = words(line);
    const shared = asked.filter(word => present.some(other => sameWord(word, other))).length;
    if (shared === 0 || shared * 2 < asked.length) return;
    if (shared > most || (shared === most && full[index] && !full[best])) [best, most] = [index, shared];
  });
  return best < 0 ? null : answer(best);
}
