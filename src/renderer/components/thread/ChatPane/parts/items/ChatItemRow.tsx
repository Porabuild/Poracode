import {
  getRuntimeItemPayload,
  type RuntimeChatItem,
} from "@/renderer/state/slices/runtimeEventSlice";
import type { ToolCallPayload } from "@/shared/contracts";
import { memo } from "react";
import { useThreadRuntimeItemSelector } from "@/renderer/state/useThreadRuntimeItem";
import type { CheckpointRevertRequest } from "../CheckpointRevertControls";
import type { ChatTimelineEntry } from "../../chatPaneSelectors";
import { AssistantMessage } from "./AssistantMessage";
import { CommandExecution } from "./CommandExecution";
import { FileChange } from "./FileChange";
import { ImageGroup } from "./ImageGroup";
import { ImageView } from "./ImageView";
import { LocalImageRevisionContext } from "./localImageRevisionContext";
import { PlanItem } from "./PlanItem";
import { ModelSwitchRow } from "./ModelSwitchRow";
import { ProviderHandoffRow } from "./ProviderHandoffRow";
import { QuestionAnswer } from "./QuestionAnswer";
import { Reasoning } from "./Reasoning";
import { SubAgentToolCall } from "./SubAgentToolCall";
import { ToolCallGroup } from "./ToolCallGroup";
import { MessageReplyAnswer } from "./MessageReplyAnswer";
import { WebSearchItem } from "./WebSearchItem";
import { isDelegatedAgentTool } from "./toolDisplay";
import { completedToolVideoSources } from "@/shared/chatVideo";
import { MarkdownVideo } from "./MarkdownVideo";
import { useRememberToolCallItems } from "./toolCallEntrance";

interface ChatItemRowProps {
  threadId: string;
  entry: ChatTimelineEntry;
  /** True when this is the tail of the visible timeline. Drives live-group expand state. */
  isLastEntry?: boolean;
  onHeightChange?: () => void;
  onVirtualizerLayoutChange?: () => void;
  isTurnActive?: boolean;
  isReasoningLive?: boolean;
  checkpointRevert: CheckpointRevertRequest | null;
}

/**
 * Per-id store subscription: only re-renders when this row's `RuntimeChatItem`
 * reference changes (e.g. streaming deltas), not when other rows update.
 *
 * `memo`: `MessageList` re-renders whenever TanStack Virtual measures/relayouts
 * (expand/collapse, scroll). React Compiler does not guarantee skipping those
 * parent-driven passes for siblings — explicit memo isolates rows (AGENTS.md escape).
 */
export const ChatItemRow = memo(function ChatItemRow({
  threadId,
  entry,
  isLastEntry = false,
  onHeightChange,
  onVirtualizerLayoutChange,
  isTurnActive = false,
  isReasoningLive = false,
  checkpointRevert,
}: ChatItemRowProps) {
  "use no memo";
  if (entry.kind === "tool_call_group") {
    return (
      <ToolCallGroup
        threadId={threadId}
        itemIds={entry.itemIds}
        isLive={isLastEntry}
        isReasoningLive={isReasoningLive}
        {...(onHeightChange ? { onHeightChange } : {})}
        {...(onVirtualizerLayoutChange ? { onVirtualizerLayoutChange } : {})}
      />
    );
  }
  if (entry.kind === "image_group") {
    return <ImageGroup threadId={threadId} itemIds={entry.itemIds} />;
  }
  return (
    <LocalImageRevisionContext.Provider value={entry.id}>
      <SingleChatItemRow
        threadId={threadId}
        itemId={entry.id}
        isTurnActive={isTurnActive}
        isReasoningLive={isReasoningLive}
        checkpointRevert={checkpointRevert}
      />
    </LocalImageRevisionContext.Provider>
  );
});

const SingleChatItemRow = memo(function SingleChatItemRow({
  threadId,
  itemId,
  isTurnActive,
  isReasoningLive,
  checkpointRevert,
}: {
  threadId: string;
  itemId: string;
  isTurnActive: boolean;
  isReasoningLive: boolean;
  checkpointRevert: CheckpointRevertRequest | null;
}) {
  // AssistantMessage subscribes to the body itself. Only track its lifecycle here.
  const item = useThreadRuntimeItemSelector(threadId, itemId, (value) =>
    value?.type === "assistant_message" ? value.state : value,
  );
  useRememberToolCallItems(itemId);
  if (import.meta.env.DEV && window.localStorage.getItem("lc-chat-debug-renders") === "1") {
    console.log("[lc-chat-debug] ChatItemRow render", {
      threadId,
      itemId,
      type: typeof item === "string" ? "assistant_message" : (item?.type ?? "(missing)"),
      state: typeof item === "string" ? item : (item?.state ?? "(n/a)"),
    });
  }
  if (!item) return null;
  if (typeof item === "string") {
    return <AssistantMessage threadId={threadId} itemId={itemId} isTurnActive={isTurnActive} />;
  }
  if (item.type === "reasoning") {
    return <Reasoning item={item} isLive={isReasoningLive} />;
  }
  if (item.type === "tool_call") {
    const payload = getRuntimeItemPayload<ToolCallPayload>(item, "tool_call");
    if (isDelegatedAgentTool(payload)) {
      return <SubAgentToolCall threadId={threadId} item={item} />;
    }
  }
  const videos = completedToolVideoSources(item);
  return (
    <>
      {renderItem(threadId, item, checkpointRevert)}
      {videos.map((video) => (
        <MarkdownVideo key={video.src} {...video} />
      ))}
    </>
  );
});

function renderItem(
  threadId: string,
  item: RuntimeChatItem,
  checkpointRevert: CheckpointRevertRequest | null,
) {
  switch (item.type) {
    case "user_message":
      return (
        <MessageReplyAnswer threadId={threadId} item={item} checkpointRevert={checkpointRevert} />
      );
    case "question_answer":
      return <QuestionAnswer item={item} checkpointRevert={checkpointRevert} />;
    case "plan":
      return <PlanItem item={item} />;
    case "command_execution":
      return <CommandExecution item={item} />;
    case "file_change":
      return <FileChange item={item} />;
    // Any tool-like row may carry a generated image (Codex `imageGeneration`,
    // ACP/Claude image tools). ImageView renders the inline image card and
    // falls back to the standard ToolCall accordion when there's no image.
    case "image_view":
    case "tool_call":
    case "mcp_tool_call":
    case "dynamic_tool_call":
      return <ImageView item={item} threadId={threadId} />;
    case "web_search":
      return <WebSearchItem item={item} />;
    case "provider_handoff":
      return <ProviderHandoffRow threadId={threadId} item={item} />;
    case "model_switch":
      return <ModelSwitchRow threadId={threadId} item={item} />;
    case "error":
      return null;
    default:
      return null;
  }
}
