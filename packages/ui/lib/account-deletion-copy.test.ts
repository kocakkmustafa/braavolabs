import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// BRA-122: the Terms section 9, the public account-deletion page and the app
// deletion flow must tell the same story as DELETE /api/v1/users/me:
// the in-app deletion is immediate and irreversible, and a store subscription
// (Apple / Google) is cancelled by the user in the store, not by deleting the account.

const dir = fileURLToPath(new URL("../messages/", import.meta.url));
const codes = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
const load = (code: string) => JSON.parse(readFileSync(`${dir}${code}.json`, "utf8"));

const termsDeletion = (m: any): string => m.static.legal.terms.sections[8].body;
const pageInApp = (m: any): string => m.uiCopy.m29f4515a2181;
const pageSubscription = (m: any): string => m.uiCopy.m262a258637ac;

describe("account deletion copy (BRA-122)", () => {
  const en = load("en");

  it("terms section 9 states immediate, irreversible in-app deletion and separate store cancellation", () => {
    const body = termsDeletion(en);
    expect(body).toMatch(/immediately/i);
    expect(body).toMatch(/cannot be undone/i);
    expect(body).toMatch(/App Store or Google Play/);
  });

  it("deletion page no longer denies the in-app deletion control", () => {
    const body = pageInApp(en);
    expect(body).not.toMatch(/promise an in-app deletion control/i);
    expect(body).toMatch(/in the app/i);
    expect(body).toMatch(/immediately/i);
  });

  it("deletion page tells users to cancel store subscriptions in the store", () => {
    const body = pageSubscription(en);
    expect(body).not.toMatch(/without claiming a store or in-app flow/i);
    expect(body).toMatch(/App Store or Google Play/);
    expect(body).toMatch(/cancel/i);
  });

  it.each(codes)("%s carries the store-cancellation fact on both surfaces", (code) => {
    const m = load(code);
    expect(termsDeletion(m)).toMatch(/App Store/);
    expect(termsDeletion(m)).toMatch(/Google Play/);
    expect(pageSubscription(m)).toMatch(/App Store/);
    expect(pageSubscription(m)).toMatch(/Google Play/);
  });
});

const NEW_ACCOUNT: Record<string, string> = {
  tr: "Devam eden bir abonelik yeni bir hesaba bağlanamaz.",
  en: "A running subscription cannot be attached to a new account.",
  es: "Una suscripción en curso no se puede vincular a una cuenta nueva.",
  "es-419": "Una suscripción en curso no se puede vincular a una cuenta nueva.",
  "pt-BR": "Uma assinatura em andamento não pode ser vinculada a uma nova conta.",
  de: "Ein laufendes Abonnement kann nicht mit einem neuen Konto verknüpft werden.",
  fr: "Un abonnement en cours ne peut pas être associé à un nouveau compte.",
  ja: "利用中のサブスクリプションは、新しいアカウントに紐付けることはできません。",
  ar: "لا يمكن ربط اشتراك جارٍ بحساب جديد.",
  it: "Un abbonamento in corso non può essere collegato a un nuovo account.",
  ko: "이용 중인 구독은 새 계정에 연결할 수 없습니다.",
  id: "Langganan yang sedang berjalan tidak dapat ditautkan ke akun baru.",
  pl: "Trwającej subskrypcji nie można przypisać do nowego konta.",
  hi: "चालू सदस्यता को किसी नए खाते से नहीं जोड़ा जा सकता।",
  "zh-Hans": "正在生效的订阅无法关联到新账户。",
};

describe("the screen after an account deletion", () => {
  it.each(codes)("%s says that a running subscription cannot be attached to a new account", (code) => {
    expect(NEW_ACCOUNT[code]).toBeTruthy();
    expect(load(code).auth.closed.apple.endsWith(NEW_ACCOUNT[code])).toBe(true);
  });
});
