import { ImageOff } from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useLingui } from "@lingui/react/macro";
import { lightboxBarClass } from "./ImageLightboxChrome";

/**
 * Footer status for the open image's progressive original: a spinner while the
 * card paints ahead of it, a notice once the original failed to load or decode
 * (the card stays on screen). Polite, so it never interrupts the screen reader.
 */
export function ImageLightboxOriginalStatus({ status }: { status: "loading" | "unavailable" }) {
  const { t } = useLingui();
  return (
    <span className={`${lightboxBarClass} poracode-image-lightbox__status`} aria-live="polite">
      {status === "loading" ? (
        <>
          <PixelLoader size="xs" aria-hidden />
          {t`Loading full resolution…`}
        </>
      ) : (
        <>
          <ImageOff className="size-3.5" aria-hidden />
          {t`Full resolution unavailable`}
        </>
      )}
    </span>
  );
}
