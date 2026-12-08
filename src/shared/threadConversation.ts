import { assistantDisplayText } from "./assistantMessageText";
import { messageItemPayloadSchema } from "./contracts/runtimeEvent";
import type { PersistedRuntimeItem } from "./ipc/schemas";
import { formatDiffCommentPrompt, threadMentionLabel } from "./promptContent";

/** The same display text is returned for local and mediated conversation reads. */
export function conversationItemText(item: PersistedRuntimeItem): string {
  const assistantText = item.type === "assistant_message" ? assistantDisplayText(item) : undefined;
  const streamed = Object.values(item.streams).join("").trim();
  if (streamed && assistantText === undefined) return streamed;
  const payload = messageItemPayloadSchema.safeParse(item.payload);
  if (!payload.success) return assistantText?.trim() ?? "";
  const payloadText = payload.data.content
    .map((block) => {
      switch (block.kind) {
        case "text":
          return assistantText === undefined ? block.text : "";
        case "skill":
          return block.pluginName ? `@${block.pluginName}` : block.invocation;
        case "mcp":
          return `@${block.name}`;
        case "thread":
          return `@${threadMentionLabel(block)}`;
        case "diff_comment":
          return formatDiffCommentPrompt(block);
        case "file":
          return `@${block.path}`;
        case "image":
          return `[image: ${block.path ?? block.name ?? "attachment"}]`;
      }
    })
    .join("")
    .trim();
  return [assistantText?.trim(), payloadText].filter(Boolean).join("\n");
}

export function projectConversationItem(item: PersistedRuntimeItem, maxChars: number) {
  const text = conversationItemText(item);
  return {
    itemId: item.id,
    role: item.type === "user_message" ? ("user" as const) : ("assistant" as const),
    type: item.type,
    state: item.state,
    ...(text
      ? text.length > maxChars
        ? { text: `${text.slice(0, maxChars)}…`, truncated: true as const }
        : { text }
      : {}),
  };
}
