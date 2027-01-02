import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Sentences whose translation has to keep a distinction the English makes.

const dir = fileURLToPath(new URL("../messages/", import.meta.url));
const flatten = (value: unknown, path: string, out: Record<string, string>): Record<string, string> => {
  if (typeof value === "string") out[path] = value;
  else if (value && typeof value === "object")
    for (const [key, child] of Object.entries(value)) flatten(child, path ? `${path}.${key}` : key, out);
  return out;
};
const load = (code: string) => flatten(JSON.parse(readFileSync(`${dir}${code}.json`, "utf8")), "", {});
const messages = Object.fromEntries(
  ["en", "tr", "de", "es-419", "pt-BR", "fr", "ja", "ar", "it", "ko", "id", "pl", "hi", "zh-Hans"].map((code) => [code, load(code)]),
);
const text = (code: string, key: string): string => {
  const value = messages[code][key];
  expect(value, `${code} ${key}`).toBeTypeOf("string");
  return value;
};

// [key, language, what the sentence has to say]
const says: [string, string, RegExp][] = [
  // The switch that is off is the step gate, not the need for approval.
  ["app.plan.approvalGate", "tr", /adım onay kapısı/],
  ["app.plan.approvalGate", "de", /Freigabesperre für Schritte/],
  ["app.plan.approvalGate", "es-419", /control de aprobación por paso/],
  ["app.plan.approvalGate", "pt-BR", /etapa de aprovação/],
  ["app.plan.approvalGate", "fr", /blocage d’approbation par étape/],
  ["app.plan.approvalGate", "it", /controllo di approvazione del passaggio/],
  ["app.plan.approvalGate", "id", /gerbang persetujuan langkah/],
  ["app.plan.approvalGate", "pl", /bramka zatwierdzania kroków/],
  ["app.plan.approvalGate", "ja", /ステップの承認ゲート/],
  ["app.plan.approvalGate", "ko", /단계 승인 게이트/],
  ["app.plan.approvalGate", "zh-Hans", /步骤审批关卡/],
  ["app.plan.approvalGate", "ar", /بوابة الموافقة على الخطوة/],
  ["app.plan.approvalGate", "hi", /चरण का अनुमोदन-गेट/],
  ["app.billing.planEnterpriseName", "tr", /^Eski plan — elle inceleme$/],
  // Sentences approved word for word: a forecast, what a budget does not do, and what asks for an approval.
  ["app.dashboard.forecast.over_budget_warning", "tr", /^Bu gidişle bu ayın harcaması bütçenizi aşacak\. Bütçe, çalıştırmalarınızı durdurmaz\.$/],
  ["app.dashboard.forecast.over_budget_warning", "en", /^At this pace, this month's spending will go over your budget\. The budget does not stop your runs\.$/],
  ["app.dashboard.forecast.over_budget_limits_on", "tr", /^Bu gidişle bu ayın harcaması bütçenizi aşıyor\.$/],
  ["app.autonomy.moneyNote", "tr", /^Para harcayan işlemler, desteklenen yerlerde onayınızı ister\. Kendi anahtarınızla yapay zekâ kullanımı sormadan ücret doğurur\.$/],
  ["runtime.md2687779b5c7", "tr", /^Etkin değil$/],
  ["runtime.md2687779b5c7", "en", /^Not active$/],
  ["app.dashboard.forecast.of_budget", "de", /^des Budgets prognostiziert$/],
  ["app.dashboard.forecast.of_budget", "fr", /\(projection\)/],
  ["app.dashboard.forecast.of_budget", "id", /\(proyeksi\)/],
  ["app.dashboard.forecast.of_budget", "pl", /\(prognoza\)/],
  ["app.dashboard.forecast.of_budget", "ar", /متوقَّع/],
  ["app.dashboard.forecast.budget_bar_label", "fr", /\(projection\)/],
  ["app.dashboard.forecast.budget_bar_label", "id", /\(proyeksi\)/],
  ["app.dashboard.forecast.budget_bar_label", "ar", /^المتوقع:/],
  ["app.inbox.artifactLabel", "id", /untuk disetujui/],
  ["app.inbox.receipt.failed", "tr", /^başarısız$/],
  ["app.codeChange.testsFailed", "tr", /\{count\} başarısız/],
  ["app.codeChange.testsFailedUnknown", "tr", /^başarısız:/],
  ["app.risks.labelHardStop", "tr", /^Kesin Durdurma$/],
  ["app.risks.labelHardStop", "de", /^Harter Stopp$/],
  ["app.runDetail.hardStop", "tr", /^Kesin durdur$/],
  ["runtime.mb195583a6e7f", "de", /harter Stopp/],
  ["content.docs.concepts.blocks.0.text", "tr", /Aynı hesaba ya da kuruluşa/],
  ["content.docs.concepts.blocks.8.text", "tr", /ayrı bir kuruluş/],
  ["app.onboarding.byokSubtitle", "tr", /diğer müşterilerinkinden ayrı tutulur/],
  ["app.settings.identity.client_secret_hint_new", "tr", /^Şifrelenmiş olarak saklanır \(AES-256-GCM\) ve yalnız kuruluşunuza bağlıdır\.$/],
  ["static.changelog.items.0", "tr", /istek çalıştırılmaz/],
  ["static.changelog.items.0", "es-419", /bloquean la ejecución/],
  ["static.changelog.items.0", "fr", /bloquent l’exécution/],
  ["app.billing.seats.inUse", "de", /als diese Zahl/],
  ["app.billing.seats.inUse", "es-419", /que esa cantidad/],
  ["app.billing.seats.inUse", "pt-BR", /do que isso/],
  ["app.billing.seats.inUse", "it", /più di così/],
  ["app.billing.seats.inUse", "fr", /dépasse ce chiffre/],
  ["app.billing.seats.inUse", "id", /dari itu/],
  ["app.billing.seats.inUse", "pl", /niż tyle/],
  ["app.jobs.kaput.runErrorPlain", "de", /„Wiederholen“/],
  ["app.pipelineDetail.reviewers.unreadable", "es-419", /quites/],
  ["app.orderedReviews.youAnswer", "es-419", /^Tú respondes/],
  ["app.intent.label", "fr", /voulez-vous/],
  ["app.agents.describe", "fr", /voulez-vous/],
  ["app.runDetail.sendSteer", "es-419", /orientación/],
  ["app.runDetail.steerFailed", "es-419", /orientación/],
  ["app.runDetail.sendSteer", "fr", /consigne/],
  ["app.runDetail.steerFailed", "fr", /consigne/],
  ["app.runDetail.rollback", "fr", /^Revenir en arrière$/],
  ["app.companyDetail.composerFailed", "fr", /^Échec de la génération/],
  ["app.companyDetail.dealStageLost", "ar", /^خاسرة$/],
  ["app.companyDetail.dealStageLost", "ko", /^실주$/],
  ["app.autonomy.desc.AUTONOMOUS", "fr", /mettre en pause/],
  ["app.autonomy.desc.AUTONOMOUS", "es-419", /pausarlo/],
  ["app.errors.subtitle", "pl", /związane z nadzorem/],
  ["app.jobs.kaput.runErrorPlain", "fr", /Vous pouvez/],
  ["app.analytics.loadFailed", "hi", /अनुपलब्ध" दिखाया/],
  ["uiCopy.m39a7ff600af8", "id", /^Kata sandi dibuat$/],
  ["uiCopy.m42d9b00b4a1c", "hi", /इनसे सहमत/],
  ["runtime.m4b89a821f42b", "ar", /^\{value0\} /],
  // The count on an idea card is one.
  ["runtime.m4b89a821f42b", "es-419", /^\{value0\} pipeline$/],
  ["app.pipelineDetail.reviewers.errorRequester", "es-419", /no puedes revisarlas/],
];

const stopNameKeys = [
  "content.docs.concepts.blocks.5.text",
  "content.blog.five-risk-stops-explained.desc",
  "content.blog.five-risk-stops-explained.body",
];
const frenchAddressKeys = /^(app\.(jobs|workspace|intent|models|agents)\.|app\.settings\.export|auth\.oauth\.appleNotConfigured)/;
const frenchInformal =
  /(?<![\p{L}’'])(tu|toi|ton|ta|tes)(?![\p{L}-])|(^|[.!?:] )(Vérifie|Recommence|Réessaie|Choisis|Ajoute|Utilise|Décris|Crée|Télécharge|Reconnecte)(?![\p{L}])|réessaie\./iu;
const spanishAddressKeys = /^app\.(computerScope|orderedReviews|pipelineDetail\.reviewers)\./;
const spanishFormal =
  /(?<![\p{L}])([Uu]sted|quite|elija|Lea|Reemplace|Cierre|Vuelva|vuelva|Edite|reemplácelo|Elija|Confirme|Inténtelo|inicie|Abra)(?![\p{L}])|lo permitió|de su teléfono|Es su turno/u;
const indonesianAddressKeys = /^(app\.(jobs|approvalCenter|intent|models|agents)\.|auth\.closed\.)/;
const indonesianInformal = /\bkamu\b|(data|akun|keputusan|pesan|paket)mu\b/i;

describe("translations keep the meaning of the English", () => {
  it.each(says)("%s (%s)", (key, code, pattern) => {
    expect(text(code, key)).toMatch(pattern);
  });

  it("names the five checks in the reader's language", () => {
    for (const code of ["de", "es-419", "fr", "it", "id", "pl"])
      for (const key of stopNameKeys) {
        const value = text(code, key);
        expect(value, `${code} ${key}`).not.toMatch(/hard, loop, cost|\b(hard|loop|cost)[- ]?(Stopp|Prüfung)\b/i);
        expect(value, `${code} ${key}`).not.toMatch(
          /(detención|control|controles|controlli|controllo|arrêt|contrôle|Penghentian|Pemeriksaan|pemeriksaan|Kontrola|Kontrole) (hard|loop|cost)\b/,
        );
      }
  });

  it("tells Hindi Pause from Stop, and Stop from Close", () => {
    const pause = Object.keys(messages.en).filter((key) => messages.en[key] === "Pause");
    expect(pause.length).toBeGreaterThanOrEqual(7);
    for (const key of pause) expect(text("hi", key), key).toMatch(/पॉज़/);
    expect(text("hi", "app.connections.askPause")).toMatch(/पॉज़/);
    expect(text("hi", "app.connections.stop")).toBe("रोकें");
    expect(text("hi", "app.inbox.action.stop")).toBe("रोकें");
  });

  it("does not call a stuck job stopped in Japanese", () => {
    const stuck = Object.keys(messages.en).filter((key) => key.startsWith("app.") && /\bstuck\b/i.test(messages.en[key]));
    expect(stuck.length).toBeGreaterThan(3);
    for (const key of stuck) expect(text("ja", key), key).not.toMatch(/停止中/);
  });

  it("does not call an agent a proxy in Chinese", () => {
    const agents = Object.keys(messages.en).filter((key) => key.startsWith("app.") && /\bagents?\b/i.test(messages.en[key]));
    // 代理 also stands in 代理服务, 代理机构 and 代理公司, which mean an agency.
    for (const key of agents) expect(text("zh-Hans", key), key).not.toMatch(/代理(?!服务|机构|公司|地址)/);
  });

  it.each([
    ["fr", frenchAddressKeys, frenchInformal],
    ["es-419", spanishAddressKeys, spanishFormal],
    ["id", indonesianAddressKeys, indonesianInformal],
  ])("keeps one form of address (%s)", (code, keys, wrong) => {
    const found = Object.entries(messages[code]).filter(([key, value]) => keys.test(key) && wrong.test(value));
    expect(found).toEqual([]);
  });
});
