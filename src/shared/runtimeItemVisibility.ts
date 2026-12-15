import { assistantDisplayText, hasVisibleAssistantText } from "./assistantMessageText";
import { isChatVideoSource } from "./chatVideo";
import {
  RUNTIME_REQUEST_ITEM_TYPE,
  type MessageItemPayload,
  type ToolCallPayload,
} from "./contracts";
import { isMessageReplyFormFallbackText } from "./messageReplyForm";
import { isAskUserQuestionToolName, isCrossagentSpawnAgentTool } from "./toolCallClassification";

/**
 * Structural item shape covering both RuntimeChatItem (renderer store) and
 * PersistedRuntimeItem (host/remote item pages) — the fields the visibility
 * predicate and the checkpoint anchor scan read.
 */
export interface CheckpointRuntimeItem {
  type: string;
  state: "started" | "updated" | "completed";
  payload?: unknown;
  streams: { assistant_text?: string };
  parentItemId?: string;
}

const MESSAGE_ITEM_TYPES: ReadonlySet<string> = new Set(["assistant_message", "user_message"]);
const normalizedMessagePayloads = new WeakMap<object, object>();

/**
 * The item's payload when it has the expected type. Message payloads always
 * carry a `content` array by contract; an older prompt-only user row or a
 * malformed host/provider payload without one (seen on a resumed stream's
 * `item.started`) reads as empty content instead of crashing every reader of
 * the chat. The stored history is never rewritten, and the normalized copy is
 * stable per stored payload so memoized readers keep their identity.
 */
export function getRuntimeItemPayload<T>(
  item: CheckpointRuntimeItem,
  expectedType: string,
): T | undefined {
  if (item.type !== expectedType) return undefined;
  const payload = item.payload;
  if (
    !MESSAGE_ITEM_TYPES.has(expectedType) ||
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray((payload as { content?: unknown }).content)
  ) {
    return payload as T | undefined;
  }
  let normalized = normalizedMessagePayloads.get(payload);
  if (!normalized) {
    normalized = { ...payload, content: [] };
    normalizedMessagePayloads.set(payload, normalized);
  }
  return normalized as T;
}

export function isToolLikeItem(item: CheckpointRuntimeItem): boolean {
  return (
    item.type === "tool_call" ||
    item.type === "mcp_tool_call" ||
    item.type === "image_view" ||
    item.type === "dynamic_tool_call"
  );
}

export function getToolLikePayload(item: CheckpointRuntimeItem): ToolCallPayload | undefined {
  return isToolLikeItem(item) ? (item.payload as ToolCallPayload | undefined) : undefined;
}

export function isMessageReplyFormFallback(item: CheckpointRuntimeItem, text: string): boolean {
  const form = getRuntimeItemPayload<MessageItemPayload>(item, "assistant_message")?.replyForm;
  return !item.parentItemId && isMessageReplyFormFallbackText(form, text);
}

/**
 * A `user_message` the app sent on the user's behalf because the user typed
 * nothing (see `MessageItemPayload.automatic`). It still reaches the agent but
 * is not a chat bubble, a prompt-history entry, the sticky prompt, or a prompt
 * in a handoff transcript. A message without the field (every one persisted
 * before it existed) is a typed prompt.
 */
export function isAutomaticUserMessage(item: { type: string; payload?: unknown }): boolean {
  if (item.type !== "user_message") return false;
  const payload = item.payload;
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { automatic?: unknown }).automatic === true
  );
}

/**
 * Whether a runtime item is a visible top-level user prompt in the chat
 * timeline. Shared across chat prompt surfaces (scroll-to-prompt request
 * capture and matching, sticky prompt tracking, prompt rail indexing, and
 * composer prompt history) so hidden rows such as `automatic: true`
 * handoff/resume prompts or subagent prompts are consistently excluded.
 */
export function isVisibleUserPromptItem<T extends CheckpointRuntimeItem>(
  item: T | undefined,
): item is T {
  return (
    item !== undefined &&
    item.type === "user_message" &&
    !item.parentItemId &&
    isVisibleRuntimeItem(item)
  );
}

export function isVisibleRuntimeItem(item: CheckpointRuntimeItem): boolean {
  // Plans and goals are rendered exclusively in composer docks — never inline
  // in chat. Empty completed reasoning items are already dropped at the data
  // layer.
  if (item.type === "plan" || item.type === "goal") return false;
  // The app's own prompt on the user's behalf (a provider handoff with no
  // note, the resume after a machine move) is not something the user wrote.
  if (isAutomaticUserMessage(item)) return false;
  // Open agent requests (approvals/questions) are persisted only so remote
  // clients can recover the pending prompt from a snapshot; they render as the
  // blocking request form, never as a chat row.
  if ((item.type as string) === RUNTIME_REQUEST_ITEM_TYPE) return false;
  // Error items have no renderer in the chat row switch (ChatItemRow returns
  // null for `error`); excluding them here keeps the virtualized list from
  // allocating an empty slot that shows up as a gap.
  if (item.type === "error") return false;
  // Old ACP sessions may contain completed assistant items created from a blank
  // provider stream-boundary chunk — empty, or whitespace-only (Factory Droid
  // emits "\n\n" after tool calls). They have no renderable content, so
  // allocating a virtualized row for them only produces a blank gap. Keep an
  // empty in-flight item visible for its loader. Display-text arbitration is
  // the shared helper's: the stream wins unless a completed payload is marked
  // `displayAuthoritative` (a display hook may suppress output with empty
  // text, hiding the row). Inline image payloads keep the row regardless.
  if (item.type === "assistant_message" && item.state === "completed") {
    const payload = getRuntimeItemPayload<MessageItemPayload>(item, "assistant_message");
    const hasImage =
      payload?.content.some(
        (block) =>
          block.kind === "image" ||
          (block.kind === "file" && isChatVideoSource(block.path, block.mimeType)),
      ) ?? false;
    const hasReplyForm = (payload?.replyForm?.questions.length ?? 0) > 0;
    if (!hasImage && hasReplyForm && isMessageReplyFormFallback(item, assistantDisplayText(item)))
      return false;
    if (!hasImage && !hasReplyForm && !hasVisibleAssistantText(item)) return false;
  }
  if (isToolLikeItem(item)) {
    const payload = getToolLikePayload(item);
    // AskUserQuestion is rendered as the blocking request form while open and
    // as a question_answer row after submission. ACP providers may reveal the
    // tool name only on a later update, so filter it here as a final defense
    // against both live races and already-persisted redundant rows.
    if (isAskUserQuestionToolName(payload?.name) || isAskUserQuestionToolName(payload?.title)) {
      return false;
    }
    // Successful Crossagents runs render as the richer delegated-agent row.
    // Keep failed transport calls visible because they may have no delegated row.
    if (payload?.status !== "error" && isCrossagentSpawnAgentTool(payload)) return false;
    // Tool renderers defer rows without a name. Keep those incomplete calls out
    // of the virtualized timeline and group counts until a later update names them.
    if (!payload?.name?.trim()) return false;
  }
  return true;
}
