import { notFound } from "next/navigation";
import { ComputerChat } from "../../../components/chats/ComputerChat";
import { sharedChatsEnabled } from "../../../lib/shared-chats/flag";

export const dynamic = "force-dynamic";

export default async function ChatRoute({ params }: { params: Promise<{ id: string }> }) {
  if (!sharedChatsEnabled()) notFound();
  return <ComputerChat id={decodeURIComponent((await params).id)} />;
}
