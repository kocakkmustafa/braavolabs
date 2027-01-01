/** What a client shows that does not know the second step yet, in every language of the clients. */
import { notificationLocaleFromHeader, type NotificationLocale } from "./notificationLocale";

export const SECOND_STEP_REQUIRED = "SECOND_STEP_REQUIRED";

const COPY: Record<NotificationLocale, string> = {
  en: "Enter the code from your authenticator app to sign in. If there is no field for it here, update the app.",
  tr: "Giriş yapmak için doğrulama uygulamanızdaki kodu girin. Burada kod alanı yoksa uygulamayı güncelleyin.",
  "es-419": "Ingresa el código de tu aplicación de autenticación para iniciar sesión. Si aquí no hay un campo para escribirlo, actualiza la aplicación.",
  "pt-BR": "Digite o código do seu aplicativo autenticador para entrar. Se não houver um campo para ele aqui, atualize o aplicativo.",
  de: "Gib zum Anmelden den Code aus deiner Authenticator-App ein. Gibt es hier kein Feld dafür, aktualisiere die App.",
  fr: "Saisissez le code de votre application d’authentification pour vous connecter. S’il n’y a pas de champ ici, mettez l’application à jour.",
  ja: "サインインするには認証アプリのコードを入力してください。入力欄がない場合は、アプリを更新してください。",
  ar: "أدخل الرمز من تطبيق المصادقة لتسجيل الدخول. إذا لم يظهر حقل للرمز هنا، فحدّث التطبيق.",
  it: "Inserisci il codice della tua app di autenticazione per accedere. Se qui non c’è un campo per il codice, aggiorna l’app.",
  ko: "로그인하려면 인증 앱의 코드를 입력하세요. 여기에 입력란이 없으면 앱을 업데이트하세요.",
  id: "Masukkan kode dari aplikasi autentikator untuk masuk. Jika tidak ada kolom kode di sini, perbarui aplikasi.",
  pl: "Aby się zalogować, wpisz kod z aplikacji uwierzytelniającej. Jeśli nie ma tu pola na kod, zaktualizuj aplikację.",
  hi: "साइन इन करने के लिए अपने ऑथेंटिकेटर ऐप का कोड डालें। अगर यहाँ कोड की जगह नहीं है, तो ऐप अपडेट करें।",
  "zh-Hans": "请输入身份验证器应用中的验证码以登录。如果这里没有输入框，请更新应用。",
};

export const secondStepMessage = (locale: NotificationLocale): string => COPY[locale];
export const secondStepMessageFor = (acceptLanguage: unknown): string => COPY[notificationLocaleFromHeader(acceptLanguage)];
