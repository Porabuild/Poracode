import { useEffect, useRef, useState } from "react";
import { toast } from "@heroui/react";
import { Check, Copy, Download, Paperclip, type LucideIcon } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { readBridge } from "@/renderer/bridge";
import { fetchImageBytes, toClipboardPngBytes } from "@/renderer/utils/imageActions";
import { imageUrlMetadata } from "@/renderer/utils/imageUrlMetadata";
import type { LightboxImage } from "./ImageLightbox";
import { LightboxBarButton } from "./ImageLightboxChrome";
import { runRendererAction, useRendererActionStore } from "@/renderer/state/rendererActionStore";

export function ImageLightboxActions({
  image,
  isDisabled = false,
  readPngBytes,
  onAttach,
}: {
  image: LightboxImage;
  isDisabled?: boolean;
  /** Reads the image as PNG when that is cheaper than converting its bytes. */
  readPngBytes?: () => Promise<Uint8Array<ArrayBuffer>>;
  /** Adds an "attach to composer" action that receives the image as a file. */
  onAttach?: (file: File) => void;
}) {
  const { t } = useLingui();
  const actionKey = `image:action:${image.previewSrc ?? image.src}`;
  const pending = useRendererActionStore((state) => !!state.pending[actionKey]);
  /** The image just copied: paging to another one drops the confirmation. */
  const [copiedKey, setCopiedKey] = useState<string>();
  const copied = copiedKey === actionKey;
  const copiedTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimerRef.current), []);

  async function runAction(action: "copy" | "save" | "attach") {
    const metadata = imageUrlMetadata(image.src, image.alt);
    const mime = image.mime ?? metadata.mime;
    const fileName = image.fileName ?? metadata.fileName;
    try {
      if (action === "copy") {
        const data = readPngBytes
          ? await readPngBytes()
          : await toClipboardPngBytes({
              src: image.src,
              mime,
              ...(image.readBytes ? { readBytes: image.readBytes } : {}),
            });
        if (await readBridge().copyImageToClipboard({ data })) {
          setCopiedKey(actionKey);
          window.clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = window.setTimeout(() => setCopiedKey(undefined), 1500);
        } else {
          toast.danger(t`Unable to copy image.`);
        }
      } else {
        const data = image.readBytes ? await image.readBytes() : await fetchImageBytes(image.src);
        if (action === "save") await readBridge().saveImageFile({ data, suggestedName: fileName });
        else onAttach?.(new File([data], fileName, { type: mime }));
      }
    } catch {
      toast.danger(
        action === "copy"
          ? t`Unable to copy image.`
          : action === "save"
            ? t`Unable to save image.`
            : t`Unable to attach image.`,
      );
    }
  }

  const button = (action: "copy" | "save" | "attach", label: string, icon: LucideIcon) => (
    <LightboxBarButton
      label={label}
      icon={icon}
      isPending={pending}
      isDisabled={pending || isDisabled}
      onPress={() => void runRendererAction(actionKey, () => runAction(action))}
    />
  );
  return (
    <>
      {button("copy", copied ? t`Copied` : t`Copy image`, copied ? Check : Copy)}
      {button("save", t`Save image`, Download)}
      {onAttach ? button("attach", t`Attach to composer`, Paperclip) : null}
    </>
  );
}
