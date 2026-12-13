import { Suspense, useContext, useEffect, useMemo, useState } from "react";
import type { ProjectLocation } from "@/shared/contracts";
import { INITIAL_STREAM_REVEAL_RATE } from "@/shared/streamReveal";
import { useSmoothStreamedText } from "@/renderer/hooks/useSmoothStreamedText";
import {
  SuppressInitialStreamReveal,
  readStreamRevealProgress,
  streamRevealPaintScope,
} from "@/renderer/hooks/streamRevealProgress";
import { useChatPaneActions } from "../../chatPaneActionsContext";
import { normalizeChatProjectPath } from "../../chatPathUtils";
import { ChatExternalLink } from "./ChatExternalLink";
import { InlineFilePathChip } from "./InlineFilePathChip";
import { InlineFolderPathChip } from "./InlineFolderPathChip";
import { tokenizePlainText } from "./plainTextTokens";
import { DeferredItemMarkdownInner } from "@/renderer/deferredFeatures";
import { shouldUseChunkedPlainText } from "./longPlainText";
import { splitStreamingPlainText } from "./markdownText";

export { shouldUseChunkedPlainText } from "./longPlainText";
export {
  normalizeGfmTableSeparators,
  normalizeShortCodeFenceClosers,
  splitStreamingPlainText,
} from "./markdownText";

interface ItemMarkdownProps {
  text: string;
  plainText?: boolean;
}

interface SmoothItemMarkdownProps extends ItemMarkdownProps {
  isStreaming: boolean;
  initialRevealKey?: string;
}

// Remember first paint across virtual-row and pane remounts, without retaining message text.
const revealedStreamKeys = new Set<string>();

export function SmoothItemMarkdown({
  text,
  isStreaming,
  initialRevealKey,
}: SmoothItemMarkdownProps) {
  const suppressInitialReveal = useContext(SuppressInitialStreamReveal);
  const [initialReveal] = useState(() => {
    if (suppressInitialReveal || !initialRevealKey) {
      return { text, velocity: 0, arrivalRate: INITIAL_STREAM_REVEAL_RATE };
    }
    if (
      revealedStreamKeys.has(initialRevealKey) ||
      revealedStreamKeys.has(streamRevealPaintScope(initialRevealKey))
    ) {
      return { text, velocity: 0, arrivalRate: INITIAL_STREAM_REVEAL_RATE };
    }
    const progress = readStreamRevealProgress(initialRevealKey, text.length);
    if (progress) {
      const count = Math.min(text.length, Math.floor(progress.shown));
      return {
        text: count >= text.length ? text : text.slice(0, count),
        velocity: progress.velocity,
        arrivalRate: progress.arrivalRate,
      };
    }
    return { text: "", velocity: 0, arrivalRate: INITIAL_STREAM_REVEAL_RATE };
  });
  const chunkedPlainText = shouldUseChunkedPlainText(text);
  // Long plain output is still readable as it arrives; limiting DOM updates
  // avoids repeatedly re-laying out an ever-growing paragraph every frame.
  // Rich markdown re-lexes the whole message per emission, so cap the reveal
  // cadence at ~18 Hz (55 ms) instead of display frames.
  const smoothedText = useSmoothStreamedText(
    text,
    isStreaming,
    chunkedPlainText ? 1_000 : 55,
    initialReveal.text,
    {
      ...(initialRevealKey ? { progressKey: initialRevealKey } : {}),
      initialVelocity: initialReveal.velocity,
      initialArrivalRate: initialReveal.arrivalRate,
    },
  );
  const hasRevealedText = smoothedText.length > 0;
  useEffect(() => {
    if (!initialRevealKey || !hasRevealedText) return;
    revealedStreamKeys.add(initialRevealKey);
    if (revealedStreamKeys.size > 500)
      revealedStreamKeys.delete(revealedStreamKeys.values().next().value!);
  }, [initialRevealKey, hasRevealedText]);
  const displayedText = isStreaming ? smoothedText : text;
  return <ItemMarkdown text={displayedText} plainText={chunkedPlainText} />;
}

function ChunkedPlainText({ text }: { text: string }) {
  return (
    <div className="whitespace-pre-wrap break-words text-[length:var(--lc-chat-font-size)] leading-snug text-foreground">
      {splitStreamingPlainText(text).map((chunk, index) => (
        <div key={index} style={{ contentVisibility: "auto", containIntrinsicSize: "auto 1200px" }}>
          {chunk}
        </div>
      ))}
    </div>
  );
}

/**
 * Compact markdown renderer used by every chat row (assistant, user,
 * reasoning). The heavy renderer (Streamdown + remark plugins) is lazy-loaded
 * so it doesn't block app startup; until the chunk arrives we fall back to a
 * plain-text view that still chips URLs and project paths so the first paint
 * is never blank.
 */
export function ItemMarkdown({ text, plainText = false }: ItemMarkdownProps) {
  const actions = useChatPaneActions();
  const rootNames = actions?.projectRootNames;
  if (plainText) {
    return <ChunkedPlainText text={text} />;
  }
  return (
    <Suspense
      fallback={
        <PlainText text={text} rootNames={rootNames} projectLocation={actions?.projectLocation} />
      }
    >
      <DeferredItemMarkdownInner text={text} />
    </Suspense>
  );
}

function PlainText({
  text,
  rootNames,
  projectLocation,
}: {
  text: string;
  rootNames: ReadonlySet<string> | undefined;
  projectLocation: ProjectLocation | undefined;
}) {
  const actions = useChatPaneActions();
  // Re-tokenizing on every render dominates the plain-text path during
  // streaming (regex scan over the full message body for each delta).
  // eslint-disable-next-line react-hooks/preserve-manual-memoization -- intentional escape hatch
  const formatTranscript = actions?.formatTranscriptMarkdown;
  const nodes = useMemo(
    () => tokenizePlainText(formatTranscript ? formatTranscript(text) : text, rootNames),
    [text, rootNames, formatTranscript],
  );
  const toRelative = (path: string) =>
    projectLocation ? normalizeChatProjectPath(path, projectLocation) : path;
  return (
    <div className="whitespace-pre-wrap break-words text-[length:var(--lc-chat-font-size)] leading-snug text-foreground">
      {nodes.map((node, i) => {
        if (node.kind === "text") return <span key={i}>{node.value}</span>;
        if (node.kind === "url") {
          return (
            <ChatExternalLink key={i} href={node.href} resolveTitle>
              {node.href}
            </ChatExternalLink>
          );
        }
        if (node.kind === "file") {
          return (
            <InlineFilePathChip
              key={i}
              path={toRelative(node.path)}
              line={node.line}
              endLine={node.endLine}
              onOpen={actions?.openProjectRelativePath}
            />
          );
        }
        return (
          <InlineFolderPathChip
            key={i}
            path={toRelative(node.path)}
            onRevealInTree={actions?.revealProjectFolderInTree}
            onShowInExplorer={actions?.showProjectEntryInExplorer}
          />
        );
      })}
    </div>
  );
}
