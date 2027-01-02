"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

/** The way from the list of runs to the chat of the own computer. */
export default function ChatsLink() {
  const t = useTranslations("app.sharedChats");
  if (usePathname() !== "/runs") return null;
  return <div style={{ padding: "16px 24px 0" }}><Link href="/chats" className="bv-btn bv-btn-ghost" style={{ minHeight: 44 }}>{t("openChats")}</Link></div>;
}
