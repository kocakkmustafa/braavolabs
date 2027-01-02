import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { sharedChatsEnabled } from "../../lib/shared-chats/flag";

export async function generateMetadata(): Promise<Metadata> {
  if (!sharedChatsEnabled()) return {};
  const t = await getTranslations("app.sharedChats");
  return { title: t("title"), robots: { index: false, follow: false } };
}

export default function Layout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
