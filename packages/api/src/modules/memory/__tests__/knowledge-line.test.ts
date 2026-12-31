import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findLine } from "../knowledge-line";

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
    ["When is the flight from Berlin?", "Flight to Berlin: 9:00"],
    ["When is her birthday?", "His birthday is 3 March."],
    ["When is the will signed?", "The lease is signed on 3 May."],
    ["How much does a can cost?", "A bottle costs 3."],
    ["what is the it budget", "Travel budget 10."],
    ["O blok nerede?", "A blok girişte."],
    ["o blok nerede?", "A blok girişte."],
    ["A blok nerede?", "B blok girişte."],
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
    ["¿Quién abre a la visita?", "Ana abre, visita libre."],
    ["How many weeks is the course?", "The course is 3 weeks."],
    ["Ece'nin telefonu ne?", "Ece Hanım telefonu 12."],
    ["Qui paie l'eau ?", "Le locataire paie l’eau."],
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

  it.each([["ab", 121, 6], ["cd", 46, 7], ["r", 7, 0]])("set %s: lines that do not answer are marked (%i in all, unmarked at most %i)", (set, before, now) => {
    const own = results.filter(c => set.includes(c.id[0]!));
    expect(own.filter(c => c.before > 0 && !c.right.includes(c.before))).toHaveLength(before);
    expect(own.filter(c => c.sure && !c.right.includes(c.now)).length).toBeLessThanOrEqual(now);
  });

  it("does not mark every line: more than a third of the right ones are sure", () => {
    const right = results.filter(c => c.right.includes(c.now));
    expect(right.filter(c => c.sure).length * 3).toBeGreaterThan(right.length);
  });
});
