// The echo view's nav badge: the fixture for `ui.views.<id>.badge`, counting conversations.
import { useConversations } from "@/src/contrib/sdk";

export default function useEchoCount(): number {
  return useConversations().length;
}
