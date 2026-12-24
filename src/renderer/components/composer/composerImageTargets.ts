import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";
import { selectFocusedThreadId } from "@/renderer/hooks/uiSelectors";
import { useAppStore } from "@/renderer/state/appStore";
import type { CanvasAreaPrompt } from "@/shared/canvasAreaPrompt";

/** An image for a composer, with the prompt written for it when it is a canvas area. */
export interface ComposerImage extends Partial<CanvasAreaPrompt> {
  readonly file: File;
}

type AttachImages = (images: readonly ComposerImage[]) => void;

/**
 * Mounted composers, keyed by thread id or draft inbox key, with null for one
 * that cannot take an image right now. Surfaces far from the composer in the component tree
 * (the image lightbox) read it to offer and perform "attach to composer".
 */
const useComposerImageTargets = create<{
  targets: Readonly<Record<string, AttachImages | null>>;
}>(() => ({ targets: {} }));

/** Images for a composer that is not mounted, handed over once it takes images again. */
const waitingImages = new Map<string, readonly ComposerImage[]>();

/** Gives images to a composer, or keeps them until it is on screen and able to take them. */
export function deliverComposerImages(composerId: string, images: readonly ComposerImage[]): void {
  const target = useComposerImageTargets.getState().targets[composerId];
  if (target) target(images);
  else waitingImages.set(composerId, [...(waitingImages.get(composerId) ?? []), ...images]);
}

/** Accepts images for `composerId` while mounted and `enabled`. */
export function useComposerImageTarget(
  composerId: string,
  enabled: boolean,
  onAttach: AttachImages,
): void {
  const attach = useEffectEvent(onAttach);
  useEffect(() => {
    const target: AttachImages | null = enabled ? (images) => attach(images) : null;
    useComposerImageTargets.setState((state) => ({
      targets: { ...state.targets, [composerId]: target },
    }));
    const waiting = waitingImages.get(composerId);
    if (target && waiting) {
      waitingImages.delete(composerId);
      target(waiting);
    }
    return () =>
      useComposerImageTargets.setState((state) => {
        // A remount may already have replaced this registration.
        if (state.targets[composerId] !== target) return state;
        const { [composerId]: _removed, ...targets } = state.targets;
        return { targets };
      });
  }, [composerId, enabled]);
}

function useFocusedComposerId(): string | null | undefined {
  return useAppStore((state) =>
    state.view.kind === "draft" ? `draft:${state.view.projectId}` : selectFocusedThreadId(state),
  );
}

/**
 * The composer behind a page that replaced its thread, as pages do on a phone.
 * It gets the images when the user is back on the thread.
 */
export function useReturningComposerImageTarget(): AttachImages | undefined {
  const composerId = useFocusedComposerId();
  if (!composerId) return undefined;
  return (images) => deliverComposerImages(composerId, images);
}

/**
 * The composer an image should go to: the one of the surface that opened it.
 * An image opened outside a composer or thread goes to the focused pane's, else
 * to the only one on screen (a side chat or quick composer window). Undefined
 * when that composer cannot take it; another one is never picked instead.
 */
export function useCurrentComposerImageTarget(
  openerComposerId: string | undefined,
): AttachImages | undefined {
  const focusedId = useFocusedComposerId();
  return useComposerImageTargets(({ targets }) => {
    if (openerComposerId) return targets[openerComposerId] ?? undefined;
    if (focusedId && focusedId in targets) return targets[focusedId] ?? undefined;
    const all = Object.values(targets).filter((target) => target !== null);
    return all.length === 1 ? all[0] : undefined;
  });
}
