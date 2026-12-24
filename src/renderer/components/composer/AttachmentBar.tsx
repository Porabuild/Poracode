import type { ReactNode } from "react";
import { Skeleton, Tooltip } from "@heroui/react";
import { Monitor, X } from "lucide-react";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { isRemoteSession } from "@/renderer/bridge";
import { getEntryIconUrl } from "@/renderer/components/common/fileIcons";
import { isPdfPath } from "@/shared/promptContent";
import type { ComposerMcpServerDescriptor } from "./composerMcpServers";
import {
  useRemoteImagePathSnapshot,
  useRemoteImagePathUrl,
} from "@/renderer/state/remoteServers/useRemoteImageReadiness";
import type { RemoteImageReadiness } from "@/renderer/state/remoteServers/environmentSessions";
import { attachmentImageUrl, type Attachment } from "./useAttachments";
import { useImageViewportPriority } from "@/renderer/components/common/useImageViewportPriority";
import { useDownsampledImageSrc } from "@/renderer/components/thread/useDownsampledImageSrc";
import { useAttachmentImageAuthority } from "@/renderer/components/thread/threadImageAuthority";
import {
  isClientDraftAsset,
  useClientDraftAssetPreviewUrl,
} from "@/renderer/state/composerDrafts/clientDraftDatabase";

/**
 * Enabled-MCP indicator, parameterized by a {@link ComposerMcpServerDescriptor}
 * from the composer MCP registry so adding a new MCP needs no new chip code.
 *
 * - `chip` (default): a removable pill in the composer attachment bar.
 * - `header`: a non-interactive status icon in the active-thread header. The
 *   MCP server set is bound at session-create time, so a mid-thread change
 *   can't reconfigure the running session — the icon is informational only, but
 *   rendered as a <button> to match the sibling header status controls.
 */
/** The subset of a composer MCP descriptor the chip actually renders. */
type McpChipDescriptor = Pick<
  ComposerMcpServerDescriptor,
  "icon" | "label" | "enabledTitle" | "disableLabel"
>;

export function McpChip(props: {
  descriptor: McpChipDescriptor;
  onRemove?: (() => void) | undefined;
  title?: string;
  variant?: "chip" | "header";
  /** Overrides the registry label when a plugin packages this server. */
  label?: string;
}) {
  const { t } = useLingui();
  const { descriptor, onRemove, variant = "chip" } = props;
  const Icon = descriptor.icon;
  const title = props.title ?? t(descriptor.enabledTitle);
  if (variant === "header") {
    return (
      <Tooltip delay={0}>
        <Tooltip.Trigger>
          <button
            type="button"
            className="poracode-overlay-header__controls shrink-0 rounded p-1 text-muted/60 transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
            aria-label={title}
            onClick={(e) => e.stopPropagation()}
          >
            <Icon className="size-3.5" aria-hidden="true" />
          </button>
        </Tooltip.Trigger>
        <Tooltip.Content>{title}</Tooltip.Content>
      </Tooltip>
    );
  }
  return (
    <div
      className="poracode-attachment-chip poracode-browser-chip"
      title={title}
      aria-label={title}
      role={onRemove ? "group" : "img"}
    >
      <Icon className="size-3 text-muted" aria-hidden="true" />
      <span className="poracode-attachment-chip__name">{props.label ?? t(descriptor.label)}</span>
      {onRemove ? (
        <button
          type="button"
          className="poracode-attachment-chip__delete"
          aria-label={t(descriptor.disableLabel)}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          <X className="size-2" />
        </button>
      ) : null}
    </div>
  );
}

/**
 * Computer Use is not a composer MCP registry entry (its gating lives in
 * `getComputerUseScope`), but its chip renders through {@link McpChip} with a
 * descriptor-shaped constant so there is a single chip implementation.
 */
const computerUseChipDescriptor: McpChipDescriptor = {
  icon: Monitor,
  label: msg`Computer Use`,
  enabledTitle: msg`Computer Use enabled — the agent drives desktop apps in the background; it only takes over the mouse and keyboard when a step explicitly needs the foreground or when a system-approved desktop portal requires it`,
  disableLabel: msg`Disable Computer Use`,
};

export function ComputerUseChip(props: {
  onRemove?: (() => void) | undefined;
  title?: string;
  variant?: "chip" | "header";
}) {
  const { t } = useLingui();
  const title =
    props.title ??
    (isRemoteSession()
      ? t`Computer Use enabled — the agent drives apps on the paired desktop in the background; it only takes over that desktop's mouse and keyboard when a step explicitly needs the foreground or when that desktop's system-approved portal requires it`
      : t`Computer Use enabled — the agent drives desktop apps in the background; it only takes over the mouse and keyboard when a step explicitly needs the foreground or when a system-approved desktop portal requires it`);
  return (
    <McpChip
      descriptor={computerUseChipDescriptor}
      onRemove={props.onRemove}
      title={title}
      {...(props.variant !== undefined ? { variant: props.variant } : {})}
    />
  );
}

/** Chip and preview thumbs render at 1.6em / 1.75rem; leave headroom for text scaling. */
const ATTACHMENT_THUMB_CSS_PX = 32;

/**
 * A canvas area's thumb shows the area from its left edge. The default thumbnail
 * keeps only the center, so scale the whole area instead, with enough pixels
 * left for a wide one that is cropped to the thumb's width.
 */
const AREA_THUMB_OPTIONS = { fit: "contain", resolutionScale: 4 } as const;

/**
 * Attachment thumbnail with environment keyed readiness (R3): a host-held path
 * on an environment resolves through its subscription instead of waiting for
 * an unrelated rerender. Direct/ssh (no readiness) keep the sync URL.
 */
function AttachmentImage(props: {
  readonly attachment: Attachment;
  readonly imageUrlForPath?: ((path: string) => string) | undefined;
  readonly readiness?: RemoteImageReadiness | undefined;
  readonly className: string;
  /** Chips and previews paint at different sizes, so they never share a cached thumbnail. */
  readonly thumbVariant: "chip" | "area" | "preview";
  readonly alt: string;
}) {
  const { attachment, imageUrlForPath, readiness, className, thumbVariant, alt } = props;
  const sourceAuthority = useAttachmentImageAuthority(attachment.source?.remoteServerId);
  const needsPathLookup = attachment.isImage && attachment.previewUrl === undefined;
  const isDraftAsset = needsPathLookup && isClientDraftAsset(attachment.path);
  const draftPreviewUrl = useClientDraftAssetPreviewUrl(isDraftAsset ? attachment.path : undefined);
  const usesHostPath = needsPathLookup && !isDraftAsset;
  const activeReadiness = usesHostPath
    ? attachment.source
      ? sourceAuthority.readiness
      : readiness
    : undefined;
  const { viewportRef, priority, readRank } = useImageViewportPriority(
    activeReadiness !== undefined,
  );
  const remoteUrl = useRemoteImagePathUrl(
    usesHostPath ? attachment.path : undefined,
    activeReadiness,
    activeReadiness || isDraftAsset
      ? ""
      : attachmentImageUrl(
          attachment,
          attachment.source ? sourceAuthority.imageUrlForPath : imageUrlForPath,
        ),
    priority,
    // A 32px thumbnail never needs the original: the host's downscaled card
    // variant keeps a screenshot-heavy message from pulling full-size bytes.
    "card",
    readRank,
  );
  const fullSnapshotUrl = useRemoteImagePathSnapshot(
    usesHostPath ? attachment.path : undefined,
    activeReadiness,
  );
  const url = isDraftAsset ? draftPreviewUrl : remoteUrl || fullSnapshotUrl;
  // A full-size screenshot in this small box flickers: whenever a neighbor
  // repaints (a turn's working indicator), an async decode is re-rastered
  // low-quality, then sharp. Decode synchronously and paint a device-pixel
  // thumbnail so there is no large raster left to rescale.
  const { displaySrc, onLoad, onError } = useDownsampledImageSrc(url, ATTACHMENT_THUMB_CSS_PX, {
    cacheVariant: thumbVariant,
    ...(thumbVariant === "area" ? AREA_THUMB_OPTIONS : {}),
  });
  // The watched node has to stay mounted. Swapping a skeleton for an <img>
  // rebinds the viewport observer; its first report says the new node is off
  // screen, the fetch is dropped, and the placeholder comes back. That cycle
  // repeats for as long as the bytes keep arriving.
  return (
    <span className="poracode-attachment-image-slot">
      <img
        ref={viewportRef}
        className={`${className}${url ? "" : " opacity-0"}`}
        alt={url ? alt : ""}
        decoding="sync"
        draggable={false}
        onLoad={onLoad}
        onError={onError}
        {...(url ? { src: displaySrc } : { "aria-hidden": true })}
      />
      {url ? null : <Skeleton className="absolute inset-0" role="img" aria-label={alt} />}
    </span>
  );
}

function AttachmentChip(props: {
  attachment: Attachment;
  onRemove?: ((id: string) => void) | undefined;
  onPreviewImage?: ((attachment: Attachment) => void) | undefined;
  onPreviewPdf?: ((attachment: Attachment) => void) | undefined;
  hideImageName?: boolean;
  imageUrlForPath?: ((path: string) => string) | undefined;
  remoteImageReadiness?: RemoteImageReadiness | undefined;
}) {
  const { t } = useLingui();
  const {
    attachment: att,
    onRemove,
    onPreviewImage,
    onPreviewPdf,
    hideImageName,
    imageUrlForPath,
    remoteImageReadiness,
  } = props;
  /** What the user said or picked about this image, shown instead of its name. */
  const note = att.prompt ?? att.selector;
  const labelText = note ?? att.name;
  const showLabel = !!note || !att.isImage || !hideImageName;
  const tooltip = note ? [note, att.sourceUrl].filter(Boolean).join("\n") : undefined;
  const labelClass = att.prompt
    ? "poracode-attachment-chip__name poracode-attachment-chip__prompt"
    : att.selector
      ? "poracode-attachment-chip__name poracode-attachment-chip__selector"
      : "poracode-attachment-chip__name";

  const content = (
    <>
      {att.isImage ? (
        <AttachmentImage
          attachment={att}
          imageUrlForPath={imageUrlForPath}
          readiness={remoteImageReadiness}
          className={
            att.prompt
              ? "poracode-attachment-chip__thumb poracode-attachment-chip__thumb--area"
              : "poracode-attachment-chip__thumb"
          }
          thumbVariant={att.prompt ? "area" : "chip"}
          alt={att.name}
        />
      ) : (
        <img
          className="poracode-attachment-chip__icon"
          src={getEntryIconUrl(att.name, false)}
          alt=""
          draggable={false}
        />
      )}
      {showLabel ? (
        <span className={labelClass} {...(tooltip ? { title: tooltip } : {})}>
          {labelText}
        </span>
      ) : null}
      {onRemove ? (
        <button
          type="button"
          className="poracode-attachment-chip__delete"
          aria-label={t`Remove ${att.name}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            onRemove(att.id);
          }}
        >
          <X className="size-2.5" />
        </button>
      ) : null}
    </>
  );

  // A file still being written to device storage reads as not yet attached.
  const chipClassName = att.uploading
    ? "poracode-attachment-chip opacity-60"
    : "poracode-attachment-chip";
  const onPreview = att.isImage
    ? onPreviewImage
    : isPdfPath(att.path, att.mimeType)
      ? onPreviewPdf
      : undefined;
  if (onPreview) {
    return (
      <div
        className={chipClassName}
        aria-busy={att.uploading || undefined}
        role="button"
        tabIndex={0}
        aria-label={t`Preview ${att.name}`}
        onClick={() => onPreview(att)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onPreview(att);
          }
        }}
      >
        {content}
      </div>
    );
  }

  return (
    <div className={chipClassName} aria-busy={att.uploading || undefined}>
      {content}
    </div>
  );
}

function ImagePreview(props: {
  attachment: Attachment;
  onPreviewImage?: ((attachment: Attachment) => void) | undefined;
  imageUrlForPath?: ((path: string) => string) | undefined;
  remoteImageReadiness?: RemoteImageReadiness | undefined;
}) {
  const { t } = useLingui();
  const { attachment: att, onPreviewImage, imageUrlForPath, remoteImageReadiness } = props;
  const img = (
    <AttachmentImage
      attachment={att}
      imageUrlForPath={imageUrlForPath}
      readiness={remoteImageReadiness}
      className="poracode-attachment-image-preview__img"
      thumbVariant="preview"
      alt={att.name}
    />
  );
  if (onPreviewImage) {
    return (
      <button
        type="button"
        className="poracode-attachment-image-preview"
        data-poracode-attachment-image-preview="true"
        onClick={() => onPreviewImage(att)}
        aria-label={t`Preview ${att.name}`}
      >
        {img}
      </button>
    );
  }
  return (
    <span
      className="poracode-attachment-image-preview"
      data-poracode-attachment-image-preview="true"
    >
      {img}
    </span>
  );
}

export function AttachmentBar(props: {
  attachments: Attachment[];
  onRemove?: ((id: string) => void) | undefined;
  onPreviewImage?: (attachment: Attachment) => void;
  onPreviewPdf?: (attachment: Attachment) => void;
  layout?: "inset" | "flush";
  hideImageNames?: boolean;
  imagesAsPreview?: boolean;
  imageUrlForPath?: (path: string) => string;
  remoteImageReadiness?: RemoteImageReadiness | undefined;
  leading?: ReactNode;
}) {
  const {
    attachments,
    onRemove,
    onPreviewImage,
    onPreviewPdf,
    layout = "inset",
    hideImageNames,
    imagesAsPreview,
    imageUrlForPath,
    remoteImageReadiness,
    leading,
  } = props;
  if (attachments.length === 0 && !leading) return null;

  const className =
    layout === "inset"
      ? "poracode-attachment-bar poracode-attachment-bar--inset"
      : "poracode-attachment-bar poracode-attachment-bar--flush";

  return (
    <div className={className}>
      {leading}
      {attachments.map((att) =>
        imagesAsPreview && att.isImage && !att.selector && !att.prompt ? (
          <ImagePreview
            key={att.id}
            attachment={att}
            onPreviewImage={onPreviewImage}
            imageUrlForPath={imageUrlForPath}
            remoteImageReadiness={remoteImageReadiness}
          />
        ) : (
          <AttachmentChip
            key={att.id}
            attachment={att}
            onRemove={onRemove}
            onPreviewImage={onPreviewImage}
            onPreviewPdf={onPreviewPdf}
            imageUrlForPath={imageUrlForPath}
            remoteImageReadiness={remoteImageReadiness}
            {...(hideImageNames === undefined ? {} : { hideImageName: hideImageNames })}
          />
        ),
      )}
    </div>
  );
}
