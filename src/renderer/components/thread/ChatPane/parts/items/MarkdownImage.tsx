import { useContext, useMemo, useState, type ComponentProps } from "react";
import type { ExtraProps } from "streamdown";
import { resolveLocalImageDisplayUrl } from "@/shared/localImageDisplay";
import { withLocalImageRevision } from "@/shared/localImageRevision";
import {
  fetchRemoteImagePathUrl,
  useRemoteImagePathSnapshot,
  useRemoteImagePathUrl,
} from "@/renderer/state/remoteServers/useRemoteImageReadiness";
import { normalizeAttachmentImagePath } from "@/shared/inlineImagePayload";
import { useAppStore } from "@/renderer/state/appStore";
import { useChatPaneActions } from "../../chatPaneActionsContext";
import { selectEmbeddedImageReadItem } from "../../chatPaneSelectors";
import { ImageCard } from "./ImageCard";
import { LocalImageRevisionContext } from "./localImageRevisionContext";
import { galleryImageResource } from "./threadGalleryImageReadiness";
import { invalidateCachedThreadGallery } from "./threadGalleryImages";
import { markEmbeddedFileUnloadable } from "./embeddedImageReads";
import { RemoteImageCard } from "./RemoteImageCard";
import { imageViewSourceFromMarkdownImage, resolveImageViewSource } from "./imageViewSource";
import { useImageViewportPriority } from "@/renderer/components/common/useImageViewportPriority";

// Streamdown accepts both the typed img slot and its custom-tag index signature.
type MarkdownImageProps = (ComponentProps<"img"> | Record<string, unknown>) & ExtraProps;

/**
 * Resolve sanitized, canonical sources at the live image consumer. Markdown
 * processors and completed Streamdown blocks keep no owner-bound display URL;
 * a pane authority or keyed-readiness change can update this leaf in place.
 */
export function MarkdownImage({ alt, className, src, width, height }: MarkdownImageProps) {
  const actions = useChatPaneActions();
  const revision = useContext(LocalImageRevisionContext);
  const canonicalSrc = withLocalImageRevision(typeof src === "string" ? src : "", revision);
  const isLocal = canonicalSrc.startsWith("poracode-local://");
  const authority = isLocal ? actions?.markdownLocalImageReadiness : undefined;
  const path = authority?.pathForUrl(canonicalSrc);
  const fallback = isLocal
    ? authority
      ? ""
      : actions?.remoteLocalImageUrl
        ? actions.remoteLocalImageUrl(canonicalSrc)
        : resolveLocalImageDisplayUrl(canonicalSrc)
    : canonicalSrc;
  const { viewportRef, priority, readRank } = useImageViewportPriority(
    path !== undefined && authority?.readiness !== undefined,
  );
  const readiness = authority?.readiness;
  const variantSrc = useRemoteImagePathUrl(path, readiness, fallback, priority, "card", readRank);
  const fullSnapshot = useRemoteImagePathSnapshot(path, readiness);
  const displaySrc = variantSrc || fullSnapshot || (authority ? "" : fallback);
  const resolveFullSrc =
    path && readiness ? () => fetchRemoteImagePathUrl(path, readiness) : undefined;
  const warmFull = path && readiness ? () => readiness.requestPath(path, "prefetch") : undefined;
  const [failedSrc, setFailedSrc] = useState<string>();
  // The file can be gone (a deleted worktree) while the agent's read of it is
  // still stored. That read is hidden in favor of this image, so show its copy
  // whenever the file has nothing to paint.
  const { source: storedSource, reportUnloadable } = useStoredRead(
    canonicalSrc,
    isLocal && (displaySrc === "" || failedSrc === displaySrc),
  );
  if (!canonicalSrc || /^file:/i.test(canonicalSrc.trim())) return null;
  const altText = typeof alt === "string" ? alt : "";
  if (storedSource) {
    return (
      <span ref={viewportRef} className="not-prose my-2 flex max-w-full">
        <RemoteImageCard
          source={altText ? { ...storedSource, alt: altText } : storedSource}
          isBlock
        />
      </span>
    );
  }
  return (
    <ImageCard
      viewportRef={viewportRef}
      {...(resolveFullSrc ? { resolveFullSrc } : {})}
      {...(path && readiness ? { fullResource: galleryImageResource(readiness, path) } : {})}
      {...(warmFull ? { onPreviewIntent: warmFull } : {})}
      source={imageViewSourceFromMarkdownImage({
        src: displaySrc,
        alt: altText,
        width,
        height,
        dimensionKey: canonicalSrc,
      })}
      className="not-prose my-2"
      isBlock
      onSourceError={() => {
        setFailedSrc(displaySrc);
        if (isLocal) reportUnloadable();
      }}
      {...(typeof className === "string" && className ? { imageClassName: className } : {})}
    />
  );
}

/** The agent's stored read of this message's image, resolved only when `enabled`. */
function useStoredRead(canonicalSrc: string, enabled: boolean) {
  const actions = useChatPaneActions();
  const messageId = useContext(LocalImageRevisionContext);
  const threadId = actions?.threadId;
  const readiness = actions?.remoteImageReadiness;
  const refUrl = readiness?.resolveRef ?? actions?.remoteImageRefUrl;
  const selectRead = (state: ReturnType<typeof useAppStore.getState>) => {
    const path = threadId && messageId ? normalizeAttachmentImagePath(canonicalSrc) : null;
    return path && threadId && messageId
      ? selectEmbeddedImageReadItem(state, threadId, messageId, path)
      : undefined;
  };
  const payload = useAppStore((state) => (enabled ? selectRead(state)?.payload : undefined));
  const source = useMemo(
    () =>
      payload
        ? resolveImageViewSource(payload, refUrl, {
            pendingAsPlaceholder: readiness !== undefined,
          })
        : null,
    [payload, refUrl, readiness],
  );
  const reportUnloadable = () => {
    const read = selectRead(useAppStore.getState());
    if (read && threadId && markEmbeddedFileUnloadable(read.id)) {
      invalidateCachedThreadGallery(threadId);
    }
  };
  return { source, reportUnloadable };
}
