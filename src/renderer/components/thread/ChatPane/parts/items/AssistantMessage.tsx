import { memo, useContext, useMemo } from "react";
import { Surface } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { assistantDisplayText } from "@/shared/assistantMessageText";
import { isChatVideoSource } from "@/shared/chatVideo";
import { isChatFileSource } from "@/shared/chatFile";
import { MarkdownFile } from "./MarkdownFile";
import { MarkdownVideo } from "./MarkdownVideo";
import { splitInlineVisuals, type InlineVisualPart } from "@/shared/inlineVisuals";
import { RUNTIME_STREAM_ELISION_NOTICE_PREFIX } from "@/shared/runtimeStreamRetentionPolicy";
import { MAX_NATIVE_VISUALS_PER_MESSAGE } from "@/shared/nativeVisuals";
import { MAX_HTML_VISUAL_PREVIEWS_PER_MESSAGE } from "@/shared/htmlVisuals";
import type { MessageItemPayload } from "@/shared/contracts";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useAppStore } from "@/renderer/state/appStore";
import { useShallow } from "zustand/react/shallow";
import { formatMessageTimestamp } from "@/renderer/utils/formatTime";
import type {
  LiveStreamTailCache,
  RuntimeStreamRetention,
} from "@/renderer/state/slices/runtimeStreamRetention";
import {
  getAssistantStreamTailCache,
  HYDRATED_STREAM_HEAD_CHARS,
} from "@/renderer/state/slices/runtimeStreamRetention";
import {
  getRuntimeItemPayload,
  type RuntimeChatItem,
} from "@/renderer/state/slices/runtimeEventSlice";
import { useThreadRuntimeItem } from "@/renderer/state/useThreadRuntimeItem";
import { chatMessageSurfaceClass } from "./chatMessageSurface";
import { useChatPaneActions } from "../../chatPaneActionsContext";
import { ChatReaderFollowContext } from "../../chatReaderFollow";
import { CopyTextButton } from "./CopyTextButton";
import { ImageMosaic } from "./ImageMosaic";
import { MessageItemIdContext } from "./messageItemIdContext";
import { imageViewSourceFromImageBlock } from "./imageViewSource";
import { HtmlVisual } from "./HtmlVisual";
import { HtmlVisualFile } from "./HtmlVisualFile";
import type { HtmlVisualFilePart, SplitHtmlVisualFileReferences } from "./htmlVisualFileReference";
import { NativeVisual } from "./NativeVisual";
import { SmoothItemMarkdown } from "./ItemMarkdown";
import { streamRevealKey, streamRevealSegmentKey } from "@/renderer/hooks/streamRevealProgress";
import { WindowedPlainText } from "./WindowedPlainText";
import { useWindowedAssistantText } from "./useWindowedAssistantText";
import { isMessageReplyFormFallback } from "../../../messageReplyForms";
import { selectAssistantTurnRowState } from "../../chatPaneSelectors";
import { ThreadForkTurnAction } from "../../../ThreadForkControls";
import { MarkdownCodeFenceWrapScope } from "./markdownCodeFenceWrap";

type AssistantMessageProps =
  | {
      threadId: string;
      item: RuntimeChatItem;
      itemId?: undefined;
      isTurnActive: boolean;
    }
  | {
      threadId: string;
      itemId: string;
      item?: undefined;
      isTurnActive: boolean;
    };

const EMPTY_ASSISTANT_TURN_ROW_STATE = {
  completedTurnStartedAt: undefined,
  completedTurnEndedAt: undefined,
  latestCompletedAnswerId: undefined,
  finalAnswerStatus: "none" as const,
};

export const AssistantMessage = memo(function AssistantMessage({
  threadId,
  item: itemProp,
  itemId,
  isTurnActive,
}: AssistantMessageProps) {
  const { t, i18n } = useLingui();
  const actions = useChatPaneActions();
  // Read live streamed items directly from the store subscription rather than via
  // React props so React DEV component-render logging does not slice/flatten
  // multi-megabyte ConsString streams on every delta.
  const subscribedItem = useThreadRuntimeItem(threadId, itemProp ? undefined : itemId);
  const item = itemProp ?? subscribedItem;
  // The copy action only appears under a turn's *final* answer: the message
  // must be the last top-level item of its turn — any trailing item (another
  // message, a tool call, an error from a failed turn) means the text was an
  // intermediate status note, not the answer. Every turn keeps its button, not
  // just the most recent one. Sub-agent messages (those nested under a tool
  // call) are ignored so they neither qualify nor cancel a top-level answer's
  // terminal status. A completed item at the live tail is still an
  // intermediate update until the turn itself settles, so it must not expose
  // a copy action yet.
  const {
    completedTurnStartedAt,
    completedTurnEndedAt,
    latestCompletedAnswerId,
    finalAnswerStatus,
  } = useAppStore(
    useShallow((state) =>
      item
        ? selectAssistantTurnRowState(state, threadId, item, isTurnActive)
        : EMPTY_ASSISTANT_TURN_ROW_STATE,
    ),
  );
  const payload = item
    ? getRuntimeItemPayload<MessageItemPayload>(item, "assistant_message")
    : undefined;
  // Agents (e.g. ACP providers) can embed images directly in a message as image
  // content blocks; render them inline beneath any text.
  const imageSources = useMemo(
    () =>
      (payload?.content ?? [])
        .filter((b) => b.kind === "image")
        .map((b) =>
          imageViewSourceFromImageBlock(
            b,
            actions?.remoteImageReadiness?.resolveRef ?? actions?.remoteImageRefUrl,
            {
              pendingAsPlaceholder: actions?.remoteImageReadiness !== undefined,
            },
          ),
        )
        .filter((s): s is NonNullable<typeof s> => s !== null),
    [actions?.remoteImageRefUrl, actions?.remoteImageReadiness, payload?.content],
  );
  if (!item) return null;
  const isStreaming = item.state !== "completed";
  // Stream/payload arbitration lives in the shared helper so find-in-chat and
  // transcript exports always agree with what this component renders.
  const rawText = assistantDisplayText(item);
  const isStreamText = rawText === item.streams.assistant_text;
  const retention = isStreamText ? item.streamRetention?.assistant_text : undefined;
  const liveTailCache = isStreamText
    ? getAssistantStreamTailCache(item, rawText.length)
    : undefined;
  const showCopyButton = finalAnswerStatus === "confirmed" && !isStreaming && rawText.length > 0;
  const keepActionsVisible = showCopyButton && item.id === latestCompletedAnswerId;
  const videos = (payload?.content ?? []).filter(
    (block) => block.kind === "file" && isChatVideoSource(block.path, block.mimeType),
  );
  // Canonical file blocks explicitly declare a file, so any safe local ref
  // (any extension) becomes a file chip; unsafe refs stay inert.
  const fileCards = (payload?.content ?? []).filter(
    (block) =>
      block.kind === "file" &&
      !isChatVideoSource(block.path, block.mimeType) &&
      (isChatFileSource(block.path) || /^https?:\/\//iu.test(block.path)),
  );
  // The tail answer's copy action becomes available only once its turn
  // settles. Reserve the same strip while the answer is still a candidate so
  // revealing the button cannot grow the virtual row and move the transcript
  // past the pinned bottom edge.
  const reserveCopyButtonSpace = finalAnswerStatus !== "none" && rawText.length > 0;
  const textBody =
    rawText.length > 0 && !isMessageReplyFormFallback(item, rawText) ? (
      <AssistantTextBody
        key={isStreamText ? "stream" : "payload"}
        readText={() => rawText}
        textLength={rawText.length}
        isStreaming={isStreaming}
        threadId={threadId}
        itemId={item.id}
        isTurnActive={isTurnActive}
        initialRevealKey={
          item.observedLive && isTurnActive
            ? streamRevealKey(threadId, item.id, "assistant_text")
            : undefined
        }
        {...(retention ? { readRetention: () => retention } : {})}
        {...(liveTailCache ? { liveTailCache } : {})}
      />
    ) : null;
  return (
    <Surface variant="transparent" className={chatMessageSurfaceClass}>
      <MessageItemIdContext value={item.id}>
        <MarkdownCodeFenceWrapScope key={item.id} className="min-w-0 leading-snug">
          {textBody}
          {videos.map((block, index) =>
            block.kind === "file" ? (
              <MarkdownVideo
                key={`${block.path}:${index}`}
                src={block.path}
                {...(block.name ? { name: block.name } : {})}
                {...(block.mimeType ? { mimeType: block.mimeType } : {})}
              />
            ) : null,
          )}
          {fileCards.map((block, index) =>
            block.kind === "file" ? (
              <MarkdownFile
                key={`${block.path}:${index}`}
                src={block.path}
                {...(block.name ? { name: block.name } : {})}
                {...(block.mimeType ? { mimeType: block.mimeType } : {})}
              />
            ) : null,
          )}
          {imageSources.length > 0 ? (
            <div className="mt-1">
              <ImageMosaic sources={imageSources} />
            </div>
          ) : null}
          {isStreaming &&
          rawText.length === 0 &&
          imageSources.length === 0 &&
          videos.length === 0 &&
          fileCards.length === 0 ? (
            <div className="text-foreground-muted">
              <PixelLoader size="xxs" />
            </div>
          ) : null}
        </MarkdownCodeFenceWrapScope>
      </MessageItemIdContext>
      {reserveCopyButtonSpace || completedTurnStartedAt !== undefined ? (
        <div
          className={`poracode-message-action-strip mt-1 flex min-h-6 items-center gap-0.5 opacity-100 transition-opacity ${keepActionsVisible ? "" : "[@media(hover:hover)]:opacity-0"} [@media(hover:hover)]:group-hover/checkpoint:opacity-100 focus-within:opacity-100`}
        >
          {showCopyButton ? (
            <CopyTextButton text={rawText} label={t`Copy message`} />
          ) : reserveCopyButtonSpace ? (
            <span aria-hidden="true" className="block size-[var(--m-tap-min,1.5rem)]" />
          ) : null}
          {completedTurnStartedAt !== undefined ? (
            <ThreadForkTurnAction
              threadId={threadId}
              itemId={item.id}
              startedAt={completedTurnStartedAt}
              alwaysVisible={keepActionsVisible}
            />
          ) : null}
          {showCopyButton && completedTurnEndedAt !== undefined ? (
            /* A 24px line box matches the icon buttons, so the text snaps to
               pixels with them instead of drifting 1px at fractional offsets. */
            <time
              dateTime={new Date(completedTurnEndedAt).toISOString()}
              title={i18n.date(completedTurnEndedAt, { dateStyle: "full", timeStyle: "long" })}
              className="ml-1 whitespace-nowrap text-[length:var(--lc-chat-font-size-meta)] leading-6 tabular-nums text-muted"
            >
              {formatMessageTimestamp(completedTurnEndedAt, i18n.locale)}
            </time>
          ) : null}
        </div>
      ) : null}
    </Surface>
  );
});

function AssistantTextBody({
  readText,
  textLength: _textLength,
  isStreaming,
  readRetention,
  liveTailCache,
  threadId,
  itemId,
  isTurnActive,
  initialRevealKey,
}: {
  readText: () => string;
  textLength: number;
  isStreaming: boolean;
  readRetention?: () => RuntimeStreamRetention;
  liveTailCache?: LiveStreamTailCache;
  threadId: string;
  itemId: string;
  isTurnActive: boolean;
  initialRevealKey: string | undefined;
}) {
  const splitHtmlVisualFileReferences = useChatPaneActions()?.splitHtmlVisualFileReferences;
  const text = readText();
  const retention = readRetention?.();
  // Retained head/tail text cannot prove a fenced source block is intact.
  // Hydrated history has no local offsets, so also recognize its prefix notice.
  const elided =
    (retention?.elidedChars ?? 0) > 0 ||
    (liveTailCache
      ? liveTailCache.hasHydratedElisionNotice
      : text.slice(0, HYDRATED_STREAM_HEAD_CHARS).includes(RUNTIME_STREAM_ELISION_NOTICE_PREFIX));
  const parts = elided
    ? undefined
    : splitAssistantVisuals(
        text,
        isStreaming ? undefined : splitHtmlVisualFileReferences,
        liveTailCache,
      );
  let nativeCount = 0;
  let htmlCount = 0;
  if (parts?.some((part) => part.kind !== "markdown")) {
    return parts.map((part, index) =>
      part.kind === "visual" ? (
        <HtmlVisual
          key={index}
          html={part.html}
          title={part.title}
          version={part.version}
          complete={part.complete && !isStreaming}
          isStreaming={isStreaming && isTurnActive}
          limited={htmlCount++ >= MAX_HTML_VISUAL_PREVIEWS_PER_MESSAGE}
        />
      ) : part.kind === "html-file" ? (
        <HtmlVisualFile
          key={index}
          path={part.path}
          title={part.title}
          limited={htmlCount++ >= MAX_HTML_VISUAL_PREVIEWS_PER_MESSAGE}
        />
      ) : part.kind === "native" ? (
        <NativeVisual
          key={index}
          source={part.source}
          title={part.title}
          version={part.version}
          complete={part.complete && !isStreaming}
          isStreaming={isStreaming && isTurnActive}
          threadId={threadId}
          itemId={itemId}
          ordinal={nativeCount}
          limited={nativeCount++ >= MAX_NATIVE_VISUALS_PER_MESSAGE}
        />
      ) : (
        <AssistantProseTextBody
          key={index}
          readText={() => part.text}
          textLength={part.text.length}
          isStreaming={isStreaming}
          initialRevealKey={
            initialRevealKey ? streamRevealSegmentKey(initialRevealKey, index) : undefined
          }
        />
      ),
    );
  }
  return (
    <AssistantProseTextBody
      readText={readText}
      textLength={text.length}
      isStreaming={isStreaming}
      initialRevealKey={initialRevealKey}
      {...(readRetention ? { readRetention } : {})}
      {...(liveTailCache ? { liveTailCache } : {})}
    />
  );
}

function splitAssistantVisuals(
  text: string,
  splitFileReferences: SplitHtmlVisualFileReferences | undefined,
  liveTailCache?: LiveStreamTailCache,
): (InlineVisualPart | HtmlVisualFilePart)[] | undefined {
  if (liveTailCache && !liveTailCache.hasInlineVisualMarker) {
    return splitFileReferences?.(text);
  }
  if (!text.includes("poracode-html-v") && !text.includes("poracode-visual-v")) {
    return splitFileReferences?.(text);
  }
  const parts = splitInlineVisuals(text);
  return splitFileReferences
    ? parts.flatMap<InlineVisualPart | HtmlVisualFilePart>((part) =>
        part.kind === "markdown" ? splitFileReferences(part.text) : [part],
      )
    : parts;
}

function AssistantProseTextBody({
  readText,
  textLength: _textLength,
  isStreaming,
  readRetention,
  liveTailCache,
  initialRevealKey,
}: {
  readText: () => string;
  textLength: number;
  isStreaming: boolean;
  readRetention?: () => RuntimeStreamRetention;
  liveTailCache?: LiveStreamTailCache;
  initialRevealKey: string | undefined;
}) {
  const readerFollow = useContext(ChatReaderFollowContext);
  const text = readText();
  const retention = readRetention?.();
  const body = useWindowedAssistantText(text, isStreaming, retention, readerFollow, liveTailCache);
  return body.window ? (
    <WindowedPlainText
      text={body.window.text}
      hasEarlier={body.window.start > 0}
      isBrowsingEarlier={body.isBrowsingEarlier}
      onEarlier={body.showEarlier}
      onLatest={body.showLatest}
    />
  ) : (
    <SmoothItemMarkdown
      text={text}
      isStreaming={isStreaming}
      {...(initialRevealKey ? { initialRevealKey } : {})}
    />
  );
}
