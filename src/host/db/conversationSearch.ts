import {
  conversationSearchQuerySchema,
  type ConversationSearchQuery,
} from "@/shared/conversationSearch";
import { readDatabaseAsync } from "./asyncReads";
import { bindNativeStorage } from "./nativeStorage";

export async function dbSearchConversations(input: ConversationSearchQuery) {
  const query = conversationSearchQuerySchema.parse(input);
  const owner = bindNativeStorage();
  await owner.write("index_pending_conversations", {});
  owner.assertOwner();
  return readDatabaseAsync("conversationSearch", [query]);
}
