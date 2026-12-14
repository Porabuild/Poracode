import type { ConversationSearchPage, ConversationSearchQuery } from "@/shared/conversationSearch";

export interface SearchIndexDocument {
  threadId: string;
  itemId: string;
  revision: number;
  text: string;
}

export class ConversationSearchCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversationSearchCursorError";
  }
}

/** FTS syntax is always quoted; user input never becomes a query operator. */
export function conversationSearchExpression(query: string): string | null {
  const terms = query.normalize("NFKC").match(/[\p{L}\p{N}_]+/gu);
  return terms?.length ? terms.map((term) => `"${term}"*`).join(" AND ") : null;
}

/** Type-only contract for the native read service. */
export type ConversationSearchPageReader = (
  input: ConversationSearchQuery,
) => ConversationSearchPage;
