/** The one sentence that tells a person why the account is closed, in every language of the clients. */
import { notificationLocaleFromHeader, type NotificationLocale } from "./notificationLocale";

export const ACCOUNT_CLOSED = "ACCOUNT_CLOSED";

const COPY: Record<NotificationLocale, string> = {
  en: "This account is closed because Braavolabs is only for people aged 18 and over. You can still download your data and delete your account.",
  tr: "Braavolabs yalnızca 18 yaş ve üzeri kişiler için olduğundan bu hesap kapatıldı. Verilerinizi indirebilir ve hesabınızı silebilirsiniz.",
  "es-419": "Esta cuenta está cerrada porque Braavolabs es solo para personas de 18 años o más. Todavía puedes descargar tus datos y eliminar tu cuenta.",
  "pt-BR": "Esta conta foi encerrada porque o Braavolabs é apenas para pessoas com 18 anos ou mais. Você ainda pode baixar seus dados e excluir sua conta.",
  de: "Dieses Konto ist geschlossen, weil Braavolabs nur für Personen ab 18 Jahren ist. Du kannst deine Daten weiterhin herunterladen und dein Konto löschen.",
  fr: "Ce compte est fermé, car Braavolabs est réservé aux personnes de 18 ans et plus. Vous pouvez toujours télécharger vos données et supprimer votre compte.",
  ja: "Braavolabsは18歳以上の方のみを対象としているため、このアカウントは閉鎖されました。データのダウンロードとアカウントの削除は引き続き行えます。",
  ar: "أُغلق هذا الحساب لأن Braavolabs مخصص لمن بلغوا 18 عامًا فأكثر. لا يزال بإمكانك تنزيل بياناتك وحذف حسابك.",
  it: "Questo account è chiuso perché Braavolabs è riservato a chi ha almeno 18 anni. Puoi ancora scaricare i tuoi dati ed eliminare il tuo account.",
  ko: "Braavolabs는 만 18세 이상만 사용할 수 있어 이 계정이 폐쇄되었습니다. 데이터를 다운로드하고 계정을 삭제하는 것은 계속 가능합니다.",
  id: "Akun ini ditutup karena Braavolabs hanya untuk orang berusia 18 tahun ke atas. Anda masih dapat mengunduh data Anda dan menghapus akun Anda.",
  pl: "To konto jest zamknięte, ponieważ Braavolabs jest tylko dla osób, które ukończyły 18 lat. Nadal możesz pobrać swoje dane i usunąć konto.",
  hi: "यह खाता बंद है क्योंकि Braavolabs केवल 18 वर्ष और उससे अधिक उम्र के लोगों के लिए है। आप अब भी अपना डेटा डाउनलोड कर सकते हैं और अपना खाता हटा सकते हैं।",
  "zh-Hans": "此账户已关闭，因为 Braavolabs 仅面向年满 18 周岁的用户。你仍可以下载自己的数据并删除账户。",
};

export function accountClosedMessage(locale: NotificationLocale): string {
  return COPY[locale];
}

export function accountClosedMessageFor(acceptLanguage: unknown): string {
  return COPY[notificationLocaleFromHeader(acceptLanguage)];
}
