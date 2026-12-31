// What a question to a picked document asks about, without a model or a language service. A word that shapes a question in
// one language is a subject in another (son, war, para, su, hat), so the language of the question decides which are left out.

// Letters compare without case, Latin accents (also the dotted and dotless i)
// or Arabic vowel marks.
export const fold = (text: string) => text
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
export function words(folded: string) {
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

interface Language {
  /** Words that are a subject in none of these languages: always left out, and they show the language. */
  plain: Set<string>;
  /** Words that are a subject elsewhere: left out only when the question is in this language. */
  only: Set<string>;
  /** Those of `only` that ask: with a question mark they show the language when nothing else does. */
  asks: Set<string>;
  /** Several words that ask for one thing. They are left out together. */
  phrases?: RegExp;
  letters?: RegExp;
  /** A number of years, days ...: the line has to name such a time, not the very same one. */
  count?: RegExp;
  time?: RegExp;
  /** A sum or a measure: the line has to have a number. */
  amount?: RegExp;
  /** Verbs that only repeat "how much" or "how long". */
  price?: { asked: RegExp; verb: RegExp };
  lasts?: RegExp;
  /** The word without its ending, where both sides can have another one. */
  stem?: (word: string) => string;
}

const list = (text = "") => new Set(words(fold(text)));
const whole = (...parts: string[]) => new RegExp(`(?<!\\p{L})(?:${parts.join("|")})(?!\\p{L})`, "gu");
const without = (endings: string) => {
  const form = new RegExp(`^(\\p{L}{4,}?)(?:${endings})$`, "u");
  return (word: string) => form.exec(word)?.[1] ?? word;
};
// In scripts without spaces, or with one language of these, nothing can be mixed up.
const own = (text: string, rest: Partial<Language> = {}): Language => ({ plain: list(text), only: new Set(), asks: new Set(), ...rest });

const TR_TIME = "(?:yil|gun|ay|hafta|saat|dakika)";
const TR_END = "(?:l[iu][kg][iu]?)?(?:l[ae]r)?(?:[iu]|s[iu])?(?:[iu]?m|[iu]m[iu]z|n?[dt][ae]n?|[dt][iu]r|n?[iu]n)?";
const LANGUAGES: Language[] = [
  { // English
    plain: list(`a about and any are as been but by could did do does for from had have how i if into its me must my not
      of our please should some than that the their then there they this to was we were what when where
      whether which who whom whose why with would you your`),
    only: list(`an at be can find get give has if in is it know need no on or over say show tell under us want will`),
    asks: list("is can will"),
    phrases: whole("how (?:big|far|high|large|long|many|much|often|old)", "(?:what|which) (?:date|day|kind|month|time|type|year)"),
    count: whole("how many (?:years?|months?|weeks?|days?|hours?|minutes?)"),
    time: whole("(?:years?|months?|weeks?|days?|hours?|minutes?)"),
    amount: whole("how many (?:euros?|dollars?|pounds?|lira|met(?:er|re)s?|kilos?|miles?|percent)", "what percentage"),
    lasts: whole("takes?", "lasts?"),
    price: { asked: whole("how much", "what (?:do|does|did)"), verb: whole("costs?", "pay") },
    stem: without("e|es|ed|ing"),
  },
  { // Turkish
    plain: list(`acaba bana bir bu bunun da de goster hakkinda hangi hangisi icin kac kaca kacta kadar kimde kimden
      kimdir kime kimin kimler lutfen mi midir misin mu musun nasil ne neden nedir neler nerede nerededir
      nereden nereye niye ve verir yok`),
    only: list("ile kim o var ver"),
    asks: list("kim var"),
    letters: /[\u0131\u0130\u011f\u011e\u015f\u015e]/,
    phrases: whole("ne (?:kadar|zaman)", "hangi (?:gun|saat|tarih|tur|yil)(?:de|da|te|ta)?", "saat kac(?:ta)?"),
    count: whole(`kac ${TR_TIME}${TR_END}`),
    time: whole(`${TR_TIME}${TR_END}`),
    lasts: whole("sur(?:er|uyor|ecek)"),
    price: { asked: whole("ne kadar", "kac"), verb: whole("tut(?:uyor|ar)", "od(?:uyor|eni?yor)(?:uz|um)?", "oden(?:ir|iyor)") },
    amount: whole("kac (?:lira|tl|euro|dolar|metre|metrekare|kilo|km)", "yuzde kac"),
  },
  { // German
    plain: list(`als auf aus bei bitte darf das der des dir durch durfen ein eine einem einen einer finde gibt habe haben
      heissen heisst ich im ist kann kein keine lautet mein meine mich mir muss mussen nach nicht oder ohne
      sind und uns unser unsere unserer vom von vor wann warum was welche welchem welchen welcher welches wem
      wen wer werden wie wieso wieviel wieviele wird wo woher wohin wurde zu zum zur`),
    only: list(`am an dem den die er es für hat in man mit sein uber unter war`),
    asks: new Set(),
    letters: /\u00df/,
    phrases: whole("wie (?:alt|gross|hoch|lange|oft|viele?|weit)", "welche[mnrs]? (?:art|datum|jahr|monat|tag|uhrzeit)"),
    count: whole("wie ?viele? (?:jahre?|monate?|wochen?|tage?|stunden?|minuten?)"),
    amount: whole("wie ?viele? (?:euro|dollar|franken|meter|quadratmeter|kilo|prozent)"),
    time: whole("(?:jahre?|monate?|wochen?|tage?|stunden?|minuten?)n?"),
    lasts: whole("dauert", "dauern"),
    price: { asked: whole("wie ?viel", "was"), verb: whole("kosten?", "kostete?", "bezahlen", "zahlen") },
    stem: without("e|en|et|t|st|est|te|ten"),
  },
  { // Spanish
    plain: list(`cual cuales cuando cuanta cuantas cuanto cuantos de del desde donde esta hasta la las los mi nuestra
      nuestro por porque puede pueden puedo que quien quienes se tengo una y`),
    only: list(`al como con dime el en es favor hay lo no para sin sobre son su un`),
    asks: list("como"),
    letters: /[\u00bf\u00a1\u00f1]/,
    phrases: whole("(?:que|cual) (?:dia|fecha|hora|horas|tipo)", "cuanto tiempo"),
    lasts: whole("duran?"),
    price: { asked: whole("cuanto"), verb: whole("cuestan?", "costaba", "pag(?:o|amos)") },
    count: whole("cuant[ao]s (?:anos?|mes(?:es)?|semanas?|dias?|horas?|minutos?)"),
    time: whole("(?:anos?|mes(?:es)?|semanas?|dias?|horas?|minutos?)"),
  },
  { // French
    plain: list(`a au aux avec ce ces cet cette combien dans des du est je la le les ne notre nous ou peut peux plait
      pourquoi puis quand que quel quelle quelles quels qui sont une vos votre vous y`),
    only: list(`comment de elle en et il ma moi mon nos par pas pour sa sans ses son sous sur un`),
    asks: list("comment"),
    phrases: whole("quelle?s? (?:annee|date|heure|jour|mois|type)", "combien de temps"),
    lasts: whole("dure(?:nt)?"),
    price: { asked: whole("combien"), verb: whole("coute(?:nt)?", "pay(?:e|ons|er)") },
    count: whole("combien (?:de |d')(?:ans?|annees?|mois|semaines?|jours?|heures?|minutes?)"),
    time: whole("(?:ans?|annees?|mois|semaines?|jours?|heures?|minutes?)"),
  },
  { // Portuguese
    plain: list(`a ao ate da das de do e em na nao nossa nosso o onde pode por posso quais qual quando quanta quantas
      quanto quantos que quem um uma`),
    only: list(`as com como dos favor no os para sao se sem`),
    asks: list("como"),
    letters: /[\u00e3\u00f5]/,
    phrases: whole("(?:que|qual) (?:dia|data|hora|horas|tipo)", "quanto tempo"),
    lasts: whole("duram?"),
    price: { asked: whole("quanto"), verb: whole("custam?", "pag(?:o|amos)") },
    count: whole("quant[ao]s (?:anos?|mes(?:es)?|semanas?|dias?|horas?|minutos?)"),
    time: whole("(?:anos?|mes(?:es)?|semanas?|dias?|horas?|minutos?)"),
  },
  { // Italian
    plain: list(`alla che dei del della di e favore gli i la le lo nei nel nella non nostra nostro posso qual quale quali
      quando quanta quante quanti quanto sono`),
    only: list(`al chi come con cosa da dove il per su un uno`),
    asks: list("chi come cosa dove"),
    phrases: whole("che (?:data|giorno|ora|tipo)", "quanto tempo"),
    lasts: whole("dura(?:no)?"),
    price: { asked: whole("quanto"), verb: whole("cost(?:a|ano)", "pag(?:o|hiamo)") },
    count: whole("quant[ei] (?:anni|mesi|settimane|giorni|ore|minuti)"),
    time: whole("(?:ann[oi]|mes[ei]|settiman[ae]|giorn[oi]|or[ae]|minut[oi])"),
  },
  own(`в во вы где для до есть за и из к как какая какие каким каких какова каково каков какой какое какую когда кому кто куда ли
    мне мы на наш наша не можно нужно о от откуда по под пожалуйста почему при с сколько у что чего это`, {
    lasts: whole("длится", "длятся"),
    price: { asked: whole("сколько"), verb: whole("стоит", "стоят", "платить", "платим") },
    letters: /\p{Script=Cyrillic}/u,
    count: whole("сколько (?:лет|месяцев|недель|дней|часов|минут)"),
    time: whole("(?:лет|года?|месяц(?:а|ев)?|недел[яиь]|д(?:ень|ня|ней)|час(?:а|ов)?|минут[аы]?)"),
    stem: without(`а|ы|и|у|е|я|ю|ь|ой|ом|ем|ей|ам|ами|ах|ями|ям|ях|ов|ий|ый|ая|ое|ые|ого|его|ому|ему|ым|им|ых|их|ую
      |ет|ют|ут|ит|ат|ят|ется|ются|ится|ятся`.replace(/\s/g, "")),
  }),
  own("ما ماذا متى أين كيف كم من هل هو هي في على إلى عن أن أي هذا هذه لماذا لنا لا مع بين قبل بعد", {
    letters: /\p{Script=Arabic}/u,
    count: whole("كم (?:سنة|عاما?|شهرا?|أسبوعا?|يوما?|ساعة|دقيقة)"),
    time: whole("(?:ال)?(?:سنة|سنوات|سنتان|سنتين|عاما?|أعوام|شهرا?|أشهر|شهور|شهران|شهرين|أسبوعا?|أسابيع|يوما?|أيام|يومان|يومين|ساعة|ساعات|دقيقة|دقائق)"),
  }),
  own("的 了 是 在 和 吗 呢 我 我们 你 不 为 对 给 从 到 什么 多少 哪里 哪 哪个 哪些 哪天 几 几点 多久 多长 怎么 怎么样 为什么 谁 何时 请 请问 告诉 有", {
    letters: /\p{Script=Han}/u,
    count: /(?:几|多少)个?(?:年|月|周|星期|天|日|小时|分钟)/gu,
    time: /年|月|周|星期|天|日|小时|分钟/gu,
  }),
  own("は が の を に で と も か お です ます ますか すか ある あり ありま いくつ いくら いつ 何 何時 だれ 誰 どう どこ どの どれ なぜ なん 教え て ください", {
    letters: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
    count: /何(?:年|[かヶカケ]月|週|日|時間|分)間?/gu,
    time: /年|月|週|日|時間|分/gu,
  }),
  own(`몇 무슨 어느 어떤 얼마 얼마나 얼마인가요 얼마예요 왜 어디 어디인가요 언제 언제인가요 무엇 무엇인가요 뭐 누구 어떻게 인가요 입니다 있나요
    알려 주세요 알려주세요`, {
    letters: /\p{Script=Hangul}/u,
    count: /몇 ?(?:년|개월|달|주|일|시간|분)(?:인가요|이에요|예요|입니까)?/gu,
    time: /\d ?(?:년|개월|달|주|일|시간|분)/gu,
    // 끝나나요, 끝납니다
    stem: word => word.normalize("NFD").replace(KOREAN_END, ""),
  }),
];
const KOREAN_END = new RegExp(`(?:${["나요", "\u11b8니다", "\u11b8니까", "습니다", "습니까", "\u11ab가요", "은가요", "는가요"].join("|").normalize("NFD")})$`, "u");
const LONG = /how long|ne kadar|wie lange|quanto tempo|cuanto tiempo|combien de temps/;
const PLAIN = new Set(LANGUAGES.flatMap(l => [...l.plain]));

// The tenses of a Turkish verb: kapan-ir, kapan-iyor, kapan-acak, basla-di, basl-iyor, basla-yacak.
const TENSE = /^(\p{L}{3,}?)(?:m[ae]?)?(?:[aeiu]r|m?[ae]z|[iu]yor|y?[ae]c[ae]k|[dt][iu]|m[iu]s)(?:l[ae]r|d[iu]r)?$/u;
const TR_SHORT = new RegExp(`^${TR_END}$`, "u");
function sameTurkish(short: string, long: string) {
  // yil, yildir; oda, odasi, odada
  let same = 0;
  while (same < short.length && short[same] === long[same]) same++;
  for (let at = same; at >= Math.min(3, short.length) && at > 1; at--) {
    if (TR_SHORT.test(short.slice(at)) && TR_SHORT.test(long.slice(at))) return true;
  }
  // yemek, yemegi; kitap, kitabi
  const soft = ({ k: "g", p: "b", t: "d" } as Record<string, string>)[short.at(-1)!];
  if (soft && short.length >= 4 && long.length - short.length <= 5 && long.startsWith(short.slice(0, -1) + soft)) return true;
  const [x, y] = [TENSE.exec(short), TENSE.exec(long)].map(form => form?.[1]?.replace(/[aeiu]$/, ""));
  return !!x && x === y;
}

// Equal words, the same stem with an ending added, or two endings of one stem (numbers only as written).
function sameWord(a: string, b: string, spoken: Language[]) {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (/\p{N}/u.test(short)) return false;
  if (/^[a-z]{3}$/.test(short) && (long === short + "s" || long === short + "es")) return true;
  if (short.length >= (/\p{Script=Hangul}/u.test(short) ? 2 : 4) && long.length - short.length <= 5 && long.startsWith(short)) return true;
  return spoken.some(l => l === LANGUAGES[1] ? sameTurkish(short, long) : !!l.stem && l.stem(a) === l.stem(b));
}

/** The languages that fit the question best: usually one, none when no word of it shows one. */
function languagesOf(query: string, folded: string, found: string[]) {
  const best = (score: (l: Language) => number) => {
    const scores = LANGUAGES.map(score);
    const most = Math.max(...scores);
    return most > 0 ? LANGUAGES.filter((_, i) => scores[i] === most) : [];
  };
  const shown = best(l => found.filter(word => l.plain.has(word)).length + (l.letters?.test(query) ? 2 : 0)
    + 2 * [...folded.matchAll(l.phrases ?? /(?!)/g), ...folded.matchAll(l.count ?? /(?!)/g)].length);
  return shown.length || !/[?\uff1f]/.test(query) ? shown : best(l => found.filter(word => l.asks.has(word)).length);
}

/** What the question is about, and how many of these words a line has in common with it: 0 when it is no answer. */
export function readQuestion(query: string) {
  // The Turkish word for "that" is another word than "su" (water), which it becomes without its accent.
  const folded = fold(query.replace(/(?<!\p{L})[\u015f\u015e][uU](?!\p{L})/gu, " "));
  const spoken = languagesOf(query, folded, words(folded));
  // IT, US, block A: written in capitals in a question that is not, it is a name.
  const typed = query.replace(/^[^\p{L}\p{N}]+/u, "");
  const capitals = [...typed.matchAll(/(?<![\p{L}'\u2019])\p{Lu}+(?![\p{L}'\u2019])/gu)]
    .filter(({ 0: word, index }) => word !== "I" && (word.length > 1 || index > 0));
  const names = new Set(/\p{Ll}/u.test(typed) ? capitals.map(m => fold(m[0])) : []);
  // What stands behind an English article is a noun: the will, a can.
  const nouns = new Set(spoken.length === 1 && spoken[0] === LANGUAGES[0]
    ? [...folded.matchAll(/(?<!\p{L})(?:the|an?|my|our|your) (\p{L}+)/gu)].map(m => m[1]!) : []);
  const subjects = (text: string) => [...new Set(words(text))].filter(word => {
    if (PLAIN.has(word)) return word.length === 1 && names.has(word);
    return names.has(word) || nouns.has(word) || !spoken.some(l => l.only.has(word));
  });
  const drop = (text: string, part: "phrases" | "count" | "amount" | "lasts") =>
    spoken.reduce((left, l) => l[part] ? left.replace(l[part], " ") : left, text);
  const counted = drop(folded, "count");
  const summed = drop(counted, "amount");
  const rest = drop(summed, "phrases");
  const priced = spoken.reduce((text, l) => l.price && folded.search(l.price.asked) >= 0 ? text.replace(l.price.verb, " ") : text, rest);
  const timed = counted === folded && !LONG.test(folded) ? priced : drop(priced, "lasts");
  // With nothing else in the question ("how many days?") the unit or the verb itself is asked for.
  const about = subjects(timed);
  const asked = about.length ? about : subjects(drop(folded, "phrases"));
  // "Garanti kaç yıl?": the line names a time. "Kira kaç lira?": it has a number.
  const times = about.length && counted !== folded ? spoken.flatMap(l => l.time ?? []) : [];
  const number = about.length > 0 && summed !== counted;
  const least = Math.max(Math.min(2, asked.length), asked.length / 2);
  return (line: string) => {
    if (times.length && !times.some(time => line.search(time) >= 0)) return 0;
    if (number && !/\p{N}/u.test(line)) return 0;
    const present = words(line);
    const shared = asked.filter(word => present.some(other => sameWord(word, other, spoken))).length;
    return shared >= least ? shared : 0;
  };
}
