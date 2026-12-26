import { Button, Tooltip } from "@heroui/react";
import { ZoomIn, ZoomOut, type LucideIcon } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { MIN_SCALE, type useImageLightboxZoom } from "./useImageLightboxZoom";
import {
  floatingGlassDividerClass,
  floatingGlassSurfaceClass,
} from "@/renderer/components/layout/floatingGlass";

/** Footer bar of the lightbox: the same floating glass as the find bar and the tool rail. */
export const lightboxBarClass = `${floatingGlassSurfaceClass} poracode-image-lightbox__bar`;

/** Icon button inside a {@link lightboxBarClass} bar, named by its tooltip. */
export function LightboxBarButton(props: {
  label: string;
  icon: LucideIcon;
  onPress: () => void;
  /** Set for a button that selects something; leave out for a plain action. */
  pressed?: boolean;
  isDisabled?: boolean;
  isPending?: boolean;
  /** The one action that finishes the task at hand, in the accent color. */
  isPrimary?: boolean;
  /** Takes focus when it mounts. */
  autoFocus?: boolean;
}) {
  const { label, icon: Icon, onPress, pressed, isDisabled = false, isPending = false } = props;
  const { autoFocus = false, isPrimary = false } = props;
  return (
    <Tooltip>
      <Button
        isIconOnly
        variant="ghost"
        className="poracode-image-lightbox__bar-button"
        data-primary={isPrimary || undefined}
        aria-label={label}
        {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
        isDisabled={isDisabled}
        isPending={isPending}
        autoFocus={autoFocus} // eslint-disable-line jsx-a11y/no-autofocus -- the caller replaces a focused control
        onPress={onPress}
      >
        <Icon className="size-4" />
      </Button>
      <Tooltip.Content>{label}</Tooltip.Content>
    </Tooltip>
  );
}

export function LightboxZoomControls({ zoom }: { zoom: ReturnType<typeof useImageLightboxZoom> }) {
  const { t } = useLingui();
  return (
    <>
      <LightboxBarButton
        label={t`Zoom out`}
        icon={ZoomOut}
        isDisabled={zoom.scale <= MIN_SCALE}
        onPress={zoom.zoomOut}
      />
      <span className="poracode-image-lightbox__zoom-value" aria-live="polite">
        {Math.round(zoom.scale * zoom.fit * 100)}%
      </span>
      <LightboxBarButton
        label={t`Zoom in`}
        icon={ZoomIn}
        isDisabled={zoom.scale >= zoom.maxScale}
        onPress={zoom.zoomIn}
      />
    </>
  );
}

export function LightboxBarDivider() {
  return <span className={floatingGlassDividerClass} aria-hidden />;
}
