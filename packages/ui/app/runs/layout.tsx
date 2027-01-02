import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import ChatsLink from "../../components/chats/ChatsLink";
import { sharedChatsEnabled } from "../../lib/shared-chats/flag";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("app.runsList");
  // Pages below set their own title: the template keeps the product name on it.
  return { title: { default: t("title"), template: "%s | Braavolabs" }, robots: { index: false, follow: false } };
}

export default function Layout({ children }: { children: React.ReactNode }) {
  return <>{sharedChatsEnabled() && <ChatsLink />}{children}</>;
}

