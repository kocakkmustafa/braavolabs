import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findLine, LANGUAGES } from "../knowledge-line";

const line = (question: string, ...lines: string[]) => {
  const found = findLine(lines, question);
  return found && [found.index + 1, found.sure ? "sure" : "uncertain"];
};

describe("how sure the line for a question is", () => {
  it.each([
    ["Kasko primi ne kadar?", "Trafik primi 300."],
    ["Son ödeme ne zaman?", "İlk ödeme 5 Mart."],
    ["Su faturası ne kadar?", "Elektrik faturası 300 TL."],
    ["Para cezası", "Hapis cezası yok."],
    ["But fiyatı ne kadar?", "Kanat fiyatı 100."],
    ["What is the war budget?", "Peace budget 10."],
    ["What is the hat price?", "Shoe price 10."],
    ["What is the IT budget?", "Travel budget 10."],
    ["Where is block A?", "The block is new."],
    ["Quel est le prix du pain ?", "Le prix du lait est 3."],
    ["Какой номер счёта?", "Номер телефона 12."],
    ["Son su faturası ne kadar?", "Son elektrik faturası 5."],
    ["When is check in?", "Check out is at 11."],
    ["What is the price with VAT?", "Price without VAT: 100"],
    ["What is the price without VAT?", "Price with VAT: 120"],
    ["Was ist der Preis mit Frühstück?", "Preis ohne Frühstück: 80"],
    ["Quel est le prix avec repas ?", "Prix sans repas : 12"],
    ["¿Cuál es el precio con IVA?", "Precio sin IVA: 12"],
    ["Qual é o preço com IVA?", "Preço sem IVA: 12"],
    ["Какая цена с доставкой?", "Цена без доставки: 12"],
    ["Wann fährt der Bus zum Bahnhof?", "Der Bus vom Bahnhof fährt um 9."],
    ["Wann fährt der Bus vom Bahnhof?", "Der Bus zum Bahnhof fährt um 9."],
    ["Ist das Licht an?", "Das Licht ist aus."],
    ["Ist der Laden zu?", "Der Laden ist auf."],
    ["Wie komme ich zur Schule?", "Wie komme ich von Schule"],
    ["¿Cuándo sale el tren para Madrid?", "El tren de Madrid sale a las 9."],
    ["Quando sai o trem para Santos?", "O trem de Santos sai às 9."],
    ["Quand part le train pour Lyon ?", "Le train de Lyon part à 9 heures."],
    ["Quando parte il treno per Roma?", "Il treno da Roma parte alle 9."],
    ["Quando parte il treno da Roma?", "Il treno per Roma parte alle 9."],
    ["Что лежит на столе?", "Лежит под столе ключ."],
    ["Su dahil mi?", "Elektrik dahil."],
    ["Para iade edilir mi?", "Ürün iade edilir."],
    ["Son su faturası", "Elektrik faturası 300"],
    ["Son su faturası nasıl?", "Elektrik faturası nasıl ödenir"],
    ["Qui paie l'eau ?", "Le locataire paie l'air."],
    ["TV'nin garantisi ne kadar?", "PC'nin garantisi 2 yıl."],
    ["C'nin cevabı ne?", "E'nin cevabı 4."],
    ["O'Brien's phone number?", "O'Neill's phone number: 12"],
    ["Quanto costa dell'acqua?", "Costa dell'olio: 5"],
    ["Can I come in late?", "You can pay late."],
    ["Can I come in with a dog?", "Can my dog stay with me?"],
    ["Kim's birthday?", "Anna's birthday is 3 May."],
    ["Comment deadline?", "Payment deadline: 5 May."],
    ["When is the flight from Berlin?", "Flight to Berlin: 9:00"],
    ["When is her birthday?", "His birthday is 3 March."],
    ["When is the will signed?", "The lease is signed on 3 May."],
    ["How much does a can cost?", "A bottle costs 3."],
    ["what is the it budget", "Travel budget 10."],
    ["O blok nerede?", "A blok girişte."],
    ["o blok nerede?", "A blok girişte."],
    ["A blok nerede?", "B blok girişte."],
    // A single letter or a short name, and a small word, an ending or another letter in its place.
    ["Where is block A?", "Block B has a lift."],
    ["What does plan A cost?", "Plan B has a cost of 10."],
    ["What does plan a cost?", "Plan B has a cost of 10."],
    ["WHAT DOES PLAN A COST?", "Plan B has a cost of 10."],
    ["Who sits in a?", "Anna sits in b."],
    ["5'lik paket ne kadar?", "5'li paket 30."],
    ["what is the it budget", "Travel budget 10, it is final."],
    ["When does a's class start?", "B's class: start at 9."],
    ["What does plan I cost?", "Plan B costs 10, I think."],
    ["C'deki asansör nerede?", "D'deki asansör bozuk."],
    ["Dell'inki kaç lira?", "Acer'inki 500 lira."],
    ["C'inci kat nerede?", "D'inci kat solda."],
    ["Wo ist die D'Angelo Straße?", "Die M'Angelo Straße ist hier."],
    ["D'Angelo paie quand le loyer ?", "M'Angelo paie le loyer le 5."],
    ["Où est la porte d ?", "La porte d'entrée est à gauche."],
    ["L'accueil ouvre à midi ?", "Accueil : ouvre à midi."],
    ["Quand c'otto è, treno Roma ?", "Quand m'otto è, treno Roma."],
    ["O'Lara's phone number?", "O'Neill's phone number: 12"],
    ["Quando parte il treno dall'aeroporto?", "Il treno all'aeroporto parte alle 9."],
    ["C'un kapısı nerede ve nasıl?", "D'un kapısı solda."],
    ["7'deki oda nerede?", "8'deki oda solda, 7 numara sağda."],
    ["Quel est le prix de l'A ?", "Le prix de l'E est 3."],
    ["Où est la porte L ?", "La porte B, l'autre à gauche."],
    ["Su faturası ne kadar?", "Şu elektrik faturası 300."],
    ["Blok C nerede?", "Blok Ç girişte."],
    ["What is the IT budget?", "Travel budget 10, it is final."],
    ["What is the US price?", "Ask us for the price."],
    ["Quanto è l'affitto quest'anno?", "L'affitto l'anno scorso era 900."],
    ["¿Cuándo sale el tren a Madrid?", "El tren de Madrid sale a las 9."],
    ["Quand part le train à Paris ?", "Le train de Paris part à 9 heures."],
  ])("one word of two is uncertain: %s / %s", (question, only) => {
    expect(line(question, only)).toEqual([1, "uncertain"]);
  });

  it.each([
    ["Kasko primi ne kadar?", "Kasko primi 300."],
    ["Son tarih ne zaman?", "Son tarih 3 Mart."],
    ["Şu ofis nerede?", "Ofis ikinci katta."],
    ["What is the rent?", "Rent: 900."],
    ["WHAT IS THE RENT?", "Rent: 900."],
    ["How many days of holiday do I have?", "Holiday: 5 days."],
    ["What is the IT budget?", "IT budget 10."],
    ["IT bütçesi ne?", "IT bütçesi 10."],
    ["What is the price with VAT?", "Price with VAT: 120"],
    ["When is the will signed?", "The will is signed on 3 May."],
    ["O blok nerede?", "O blok girişte."],
    ["Que paga la casa?", "La casa paga 10."],
    ["¿Quién abre en la visita?", "Ana abre, visita libre."],
    ["¿Quién está a la puerta?", "Ana está, puerta libre."],
    ["TV'NİN GARANTİSİ NE KADAR?", "TV garantisi 2 yıl."],
    ["L'eau, qui la paie ?", "Le locataire paie l'eau."],
    ["What's the rent?", "Rent: 900."],
    ["Where Is The Office?", "Office: room 3."],
    ["When I'm late?", "Late: 5."],
    ["Su faturası ne kadar?", "Bu ay su faturası 120 TL."],
    ["How much is plan A?", "Plan A is 5 a month."],
    ["C'deki asansör nerede?", "C'deki asansör girişte."],
    ["3'teki oda kimin?", "3'teki oda Ali'nin."],
    ["Where do I park?", "Park behind the house."],
    ["What does a permit cost?", "The permit cost is 5."],
    ["What is the US price?", "US price: 5"],
    ["How many weeks is the course?", "The course is 3 weeks."],
    ["Ece'nin telefonu ne?", "Ece Hanım telefonu 12."],
    ["Qui paie l'eau ?", "Le locataire paie l’eau."],
    ["Quel est le prix d'un repas ?", "Prix du repas : 12"],
    ["Google'un fiyatı ne?", "Google fiyatı 5."],
    ["TV garantisi ne kadar?", "TV'nin garantisi 2 yıl."],
    ["Dove è la chiave?", "Chiave: sotto il tappeto."],
    ["Su faturası ne kadar?", "Su faturası 120 TL."],
    ["ما هو رقم الحساب؟", "رقم الحساب 12."],
    ["비밀번호는 무엇입니까?", "비밀번호는 1234입니다."],
  ])("every word that matters is sure: %s / %s", (question, only) => {
    expect(line(question, only)).toEqual([1, "sure"]);
  });

  it("takes the line with every word before an earlier one with some of them", () => {
    expect(line("Son ödeme ne zaman?", "İlk ödeme 5 Mart.", "Son ödeme 9 Mart.")).toEqual([2, "sure"]);
    expect(line("Where is the IT office?", "The office is new.", "The IT office is new.")).toEqual([2, "sure"]);
    // None holds every word: the first of the equal ones, not the one that shares a small word.
    expect(line("Öffnungszeiten am Samstag?", "Samstag: 9 bis 13 Uhr", "Am Samstag keine Annahme.")).toEqual([1, "uncertain"]);
  });

  it("is uncertain where the subject is a small word of another language, with the right line below", () => {
    const lines = ["Elektrik faturası ödendi.", "Su borcu 9 Martta kapandı."];
    expect(line("Su faturası ödendi mi?", ...lines)).toEqual([1, "uncertain"]);
  });

  it("finds nothing by small words alone", () => {
    expect(line("Where is the will?", "The will is signed.")).toBeNull();
  });

  it("is uncertain when two lines hold every word, or the typed letters are part of another word", () => {
    expect(line("What is the rent?", "Rent is paid monthly.", "Rent: 900.")).toEqual([1, "uncertain"]);
    expect(line("rent", "Current plan: B", "Deposit: 900")).toEqual([1, "uncertain"]);
    expect(line("rent", "Current plan: B", "Rent: 900")).toEqual([1, "uncertain"]);
    expect(line("what is", "Read what is new.")).toEqual([1, "uncertain"]);
  });
});

// Without a mark, every word of the question that is no question word of its language stands on the line. So each small
// word of every language is put, as the word that parts two lines, into questions of each language that does not leave
// it out; the line holds all the rest of the question. In the order of LANGUAGES.
const FRAMES = [
  ["What _ price?", "How much is the _ price?", "Can I _ late?", "Is the _ price paid?", "Where is the Y _ price?"],
  ["_ fiyatı ne?", "_ fiyatı ne kadar?", "_ ödendi mi?", "Kapı _ nerede?", "Y'nin _ fiyatı kaç lira?"],
  ["Was kostet die _ Reise?", "Wann ist _ Reise?", "Ist _ Tür offen?", "Wo ist die _ Tür?"],
  ["¿Cuánto cuesta _ pan?", "¿Dónde está la _ llave?", "¿Quién paga _ pan?", "¿Hay _ pan?"],
  ["Combien coûte _ pain ?", "Où est la _ clé ?", "Qui paie _ pain ?", "Est-ce que _ pain est cher ?"],
  ["Quanto custa o _ pão?", "Onde está a _ chave?", "Quem paga _ pão?", "Qual é o _ preço?"],
  ["Quanto costa il _ pane?", "Dove è la _ chiave?", "Chi paga _ pane?", "Qual è il _ prezzo?"],
  ["Сколько стоит _ хлеб?", "Где _ ключ?", "Когда _ поезд?", "Кто платит за _ хлеб?"],
  ["كم سعر _ الخبز؟", "أين _ المفتاح؟"],
  ["_ 价格是多少？", "谁付 _ 水费？"],
  ["_ 価格はいくらですか？", "_ 鍵はどこですか？"],
  ["_ 가격은 얼마인가요?", "_ 열쇠는 어디에 있나요?"],
];
const ATTACHED: Record<number, string[]> = { 0: ["_'s"], 1: ["_'nin", "_'de", "_'ın"], 4: ["l'_", "d'_"], 6: ["l'_", "dell'_"] };

describe("every small word of every language", () => {
  const small = [...new Set(LANGUAGES.flatMap(({ all }) => [...all]))];
  const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const letters = [..."ABCDEFGHJKLMNOPQRSTUVWXYZ"];

  it.each(FRAMES.map((frames, i) => [i, frames] as const))("has to stand on the line of a question in another language: %i", (i, frames) => {
    const others = [...small.filter(word => !LANGUAGES[i]!.dropped.has(word)), ...letters];
    expect(others.length).toBeGreaterThan(200);
    const put = (frame: string, form: string, word: string) => frame.replace("_", () => form.replace("_", () => word));
    // Not a word that stands in the rest of the question already ("está" and "esta", "o" and "O").
    const parts = (frame: string, word: string) => !plain(frame).split(/[^\p{L}]+/u).includes(plain(word));
    const unmarked = frames.flatMap(frame => ["_", ...(ATTACHED[i] ?? [])].flatMap(form => others
      .filter(word => parts(frame, word) && findLine([put(frame, form, "Qzx")], put(frame, form, word))?.sure)
      .map(word => put(frame, form, word))));
    expect(unmarked).toEqual([]);
  });

  // The line names another letter or number in the same place, and holds the asked one elsewhere in every spelling.
  const LETTER_FRAMES = [
    ["Where is block _?", "How much is the _ plan?", "When does _ class start?"],
    ["_ blok nerede?", "Blok _ nerede?", "_ fiyatı ne kadar?", "Kapı _"],
    ["Wo ist Halle _?", "Was kostet die _ Klasse?"],
    ["¿Dónde está la sala _?", "¿Cuánto cuesta el plan _ hoy?"],
    ["Où est la porte _ ?", "Quel est le prix du plan _ ici ?"],
    ["Onde fica a sala _?", "Quanto custa o plano _ hoje?"],
    ["Dove è la porta _?", "Quanto costa il piano _ oggi?"],
    ["Где корпус _?", "Сколько стоит план _ сейчас?"],
  ];
  const ENDINGS: Record<number, string[]> = {
    0: ["_'s"],
    1: "nin nın ın un ün de da deki daki teki dekiler ninki li lı lik siz ye ya e a yi i ı le la yle dır si ler lerin ydi ce ken inki ınki unki ünkü inci ıncı uncu üncü imiz iniz im ım indeki inden ine iyle idi ise imiş".split(" ").map(end => `_'${end}`),
    2: ["_'s"], 3: ["l'_"], 4: ["l'_", "d'_", "qu'_", "c'_"], 5: ["d'_"], 6: ["l'_", "d'_", "dell'_", "quest'_", "un'_"],
  };
  // "When does a class start?" and "does I" say no name.
  const article = (frame: string, name: string) => frame === "When does _ class start?" && ["a", "i", "I"].includes(name);
  // "d'un" and "l'un" are French.
  const french = (form: string, name: string) => form === "_'un" && (name === "d" || name === "l");
  it.each(LETTER_FRAMES.map((frames, i) => [i, frames] as const))("so does a single letter or a short number: %i", (i, frames) => {
    const names = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZÇÖŞÜ", ..."abcdefghijklmnopqrstuvwxyz", "1", "3", "10", "24"];
    const unmarked = frames.flatMap(frame => ["_", ...(ENDINGS[i] ?? [])].flatMap(form => names.flatMap(name => ["X", "E", "7"]
      .filter(other => plain(other) !== plain(name) && !(i === 0 && article(frame, name)) && !french(form, name))
      .filter(other => {
        const elsewhere = [name, name.toLowerCase(), plain(name), `${plain(name)}'zz`].join(" zz ");
        const said = (word: string) => frame.replace("_", () => form.replace("_", () => word));
        return findLine([`${said(other)} zz ${elsewhere} zz`], said(name))?.sure;
      })
      .map(other => `${frame.replace("_", () => form.replace("_", () => name))} / ${other}`))));
    expect(unmarked).toEqual([]);
  });

  // Names that are, begin or end like an article or an ending, with every article in front and every ending behind.
  it.each(LETTER_FRAMES.map((frames, i) => [i, frames] as const))("so does a name that looks like an article or an ending: %i", (i, frames) => {
    const names = `Dell Acer Panel Del Isı Una Un Qu All Coll Dall Nell Sull Quest Questa Lara Leri Nina Ninova Dali Tan Dan Sia Indesit Inci Ali Ece
      Ell L'Una O'Lara O'Neill D'Angelo M'Angelo TV HP`.split(/\s+/);
    const forms = [...new Set(["_", ...Object.values(ENDINGS).flat(), "all'_", "dall'_", "nell'_", "sull'_", "coll'_", "O'_"])];
    const dotted = (text: string) => plain(text).replace(/ı/g, "i");
    // A small word of the question's own language stays one ("del" in Spanish).
    const own = (name: string) => LANGUAGES[i]!.dropped.has(plain(name));
    const unmarked = frames.flatMap(frame => forms.flatMap(form => names.filter(name => !own(name)).flatMap(name => ["Qzx", "Dell", "M'Angelo"]
      .filter(other => other !== name)
      .map(other => [other, frame.replace("_", () => form.replace("_", () => other))] as const)
      // Not where the other name or the ending is the name by the stem rule ("Quest" and "Questa", "O'Lara", "Inci'nci").
      .filter(([, said]) => !dotted(said).split(/[^\p{L}]+/u).some(word => word === dotted(name) ||
        (word.length > 3 && name.length > 3 && (word.startsWith(dotted(name)) || dotted(name).startsWith(word)))))
      .filter(([, said]) => findLine([said], frame.replace("_", () => form.replace("_", () => name)))?.sure)
      .map(([other]) => `${frame.replace("_", () => form.replace("_", () => name))} / ${other}`))));
    expect(unmarked).toEqual([]);
  });

  it("has to stand on the line of a question without a question word", () => {
    const asks = (word: string) => LANGUAGES.some(({ asking }) => asking.has(word));
    const words = [...small.filter(word => !asks(word)), ...letters, "come", "comment", "como", "dove", "kim"];
    expect(words.filter(word => findLine(["Qzx soap price: 3"], `${word} soap price?`)?.sure)).toEqual([]);
  });
});

// Invented questions to short documents. "right" holds the lines that answer, "before" the line found by the rule
// before this one (0: none). a, b: written before the rule; c, d: written after it was finished and by writers who did
// not know it; r: hard cases of earlier readers. A new rule is judged by new questions, not by these.
type Case = { id: string; q: string; lines: string[]; right: number[]; before: number };
const cases = JSON.parse(readFileSync(join(__dirname, "document-questions.json"), "utf8")) as Case[];

describe("questions to documents", () => {
  const results = cases.map(c => {
    const found = findLine(c.lines, c.q);
    return { ...c, now: found ? found.index + 1 : 0, sure: found?.sure ?? false };
  });

  it("finds a line wherever one was found before, and keeps every right one", () => {
    expect(results.filter(c => (c.before > 0) !== (c.now > 0)).map(c => c.id)).toEqual([]);
    expect(results.filter(c => c.right.includes(c.before) && !c.right.includes(c.now)).map(c => c.id)).toEqual([]);
  });

  it.each([["ab", 121, 5], ["cd", 46, 6], ["r", 7, 0]])("set %s: lines that do not answer are marked (%i in all, unmarked at most %i)", (set, before, now) => {
    const own = results.filter(c => set.includes(c.id[0]!));
    expect(own.filter(c => c.before > 0 && !c.right.includes(c.before))).toHaveLength(before);
    expect(own.filter(c => c.sure && !c.right.includes(c.now)).length).toBeLessThanOrEqual(now);
  });

  it("does not mark every line: more than a third of the right ones are sure", () => {
    const right = results.filter(c => c.right.includes(c.now));
    expect(right.filter(c => c.sure).length * 3).toBeGreaterThan(right.length);
  });
});
