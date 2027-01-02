import { notFound } from "next/navigation";
import { ComputerChats } from "../../components/chats/ComputerChat";
import { sharedChatsEnabled } from "../../lib/shared-chats/flag";

export const dynamic = "force-dynamic";

export default function ChatsRoute() {
  if (!sharedChatsEnabled()) notFound();
  return <ComputerChats />;
}
