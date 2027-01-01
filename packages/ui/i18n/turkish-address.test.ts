import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Turkish product text speaks to the reader as "siz". */

const PRONOUNS = ["sen", "seni", "sana", "senin", "sende", "senden", "kendin", "kendine", "kendini", "kendinden"];

/** Second person singular verb and condition endings. */
const ENDINGS = /(yorsun|abilirsin|ebilirsin|m[ae]zsin|ys[ae]n|[ıiuü]rs[ae]n|[ae]rs[ae]n|m[ae]zs[ae]n|m[ae]d[ıi]n)$/;

/** Words the product used to address one person with, which have no other reading in its texts. */
const WORDS = `adresin akışına alabilirsin alırsın anahtarlarında anahtarınla anlat anlattığın anlatırsın aramanla arkadaşınla ayarla açtığın bahset bas bastığında bağlantını bağlıyorsan başlatamazsın başlayasın bekle belgelerine bilgilendirileceğini bilgisayarının bütçen bütçenden denediysen deneyebilirsin deneyini dersen değilsin değişebilir değiştirebilirsin donanımında dondur edebilirsin edeceğini ediyorsun faturanı fikrini filtrelerini geldin geçir gir gördün gördüğün harmanla hazırsın hesabına hesabını hesabının ihtiyacın ihtiyacına incelemeni incelersin istediğin istemediysen isteyebilirsin istiyorsun izleyebileceğin kanallarını kapatabilirsin kararınla kaybedersen kaydettiğin kaydolmadıysan kendin kendinden kitleni kodların kodun mesajların misin modellerine modellerini nişini okuyabilirsin onayladığından onaylarsın onayını otomasyonunun parolanı planın postanı reddedebilirsin saatinle sana sayabilirsin sağlayıcın sağlayıcına sektörün seni senin seçeneğin seçtiğin seçtiğinde silebilirsin soruların söyleyebilirsin sözlerinle sıfırlayabilirsin sınırın takımın tanımla tara tarayıcında telefonundaki telefonunu tercihin tercihini terminalinde uygulaman uygulamandaki verebilirsin verini verirsen yaparsın yapmadıysan yapman yapılandır yapılandırdığın yapılandırmanı yapıştır yaz yazabilirsin yerleştir yetkin çalıştırdığın çalıştırmalarına çevrimdışısın çevrimiçisin çıktıların özelleştirebilirsin şifren şifreni`.split(/\s+/);

/** A bare imperative that ends a sentence ("Tekrar dene."). A button label has no full stop. */
const IMPERATIVE = /(?<![\p{L}])(aç|al|ara|ayarla|bağla|bak|başla|başlat|bekle|belirt|bul|çalıştır|çıkar|değiştir|dene|devret|doğrula|dokun|dön|durdur|düzelt|düzenle|ekle|eşleştir|et|gir|git|gönder|güncelle|imzala|incele|indir|iste|izle|kaldır|kapat|kaydet|kopyala|kullan|kur|oku|oluştur|onayla|paylaş|reddet|sakla|seç|sil|sıfırla|sor|söyle|tanımla|tara|temizle|tıkla|tut|ver|yap|yapıştır|yapılandır|yanıtla|yaz|yenile|yönet|yükle|yükselt)(?=[.!;](\s|$))/iu;

const lower = (text: string) => text.toLocaleLowerCase("tr");

/** Possessives that only a phrase tells apart from a third person ("its"). */
const PHRASES = [
  "ajanlarının onayınızı", "program yanıtını okur", "bilgisayarını kullanmasına", "çalıştırmaların arasında",
  "yanıtına ihtiyaç", "girdine ihtiyacı", "kararına ihtiyacı", "cihazının apns", "çalıştırmalarını ve onaylarınızı",
  "anahtarlarını ve yerel", "kuruluşun imzaladı", "^telefonunda$",
];

function addressesWithSen(text: string): string | undefined {
  const words = lower(text).match(/\p{L}+/gu) ?? [];
  const word = words.find((w) => !NOT_ADDRESS.has(w) && (PRONOUNS.includes(w) || WORDS.includes(w) || ENDINGS.test(w)));
  return word ?? lower(text).match(IMPERATIVE)?.[0] ?? PHRASES.find((p) => new RegExp(p, "u").test(lower(text)));
}

/** Words that only look like the second person. */
const NOT_ADDRESS = new Set<string>([]);

/** Legal texts (privacy, terms, cookies) are reworded separately, so this check leaves them out. */
const LEGAL = /^static\.legal\.(privacy|terms|cookies)\./;
/** Keys whose text is not said to the reader. */
// An example address, not a word said to the reader.
const EXCEPT = new Set<string>(["auth.fields.emailPlaceholder"]);

function flat(value: unknown, path: string, out: [string, string][] = []): [string, string][] {
  if (typeof value === "string") out.push([path, value]);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) flat(v, path ? `${path}.${k}` : k, out);
  return out;
}

const json = (file: string) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));

describe("Turkish texts say siz", () => {
  it.each([
    ["web catalogue", flat(json("../messages/tr.json"), "")],
    ["server mails and notifications", flat(json("../../api/src/lib/notificationCopy.json").tr, "")],
  ])("%s", (_name, texts) => {
    const found = texts
      .filter(([key]) => !LEGAL.test(key) && !EXCEPT.has(key))
      .flatMap(([key, text]) => { const word = addressesWithSen(text); return word ? [`${key}: ${word}`] : []; });
    expect(found).toEqual([]);
  });
});
