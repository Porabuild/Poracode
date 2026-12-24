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
 * Composers that are mounted and can take an image right now, keyed by thread
 * id or draft inbox key. Surfaces far from the composer in the component tree
 * (the image lightbox) read it to offer and perform "attach to composer".
 */
const useComposerImageTargets = create<{ targets: Readonly<Record<string, AttachImages>> }>(() => ({
  targets: {},
}));

/** Images for a composer that is not mounted, handed over once it takes images again. */
const waitingImages = new Map<string, readonly ComposerImage[]>();

/** Accepts images for `composerId` while mounted and `enabled`. */
export function useComposerImageTarget(
  composerId: string,
  enabled: boolean,
  onAttach: AttachImages,
): void {
  const attach = useEffectEvent(onAttach);
  useEffect(() => {
    if (!enabled) return;
    const target: AttachImages = (images) => attach(images);
    useComposerImageTargets.setState((state) => ({
      targets: { ...state.targets, [composerId]: target },
    }));
    const waiting = waitingImages.get(composerId);
    if (waiting) {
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
  return (images) =>
    waitingImages.set(composerId, [...(waitingImages.get(composerId) ?? []), ...images]);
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
    if (openerComposerId) return targets[openerComposerId];
    const focused = focusedId ? targets[focusedId] : undefined;
    if (focused) return focused;
    const all = Object.values(targets);
    return all.length === 1 ? all[0] : undefined;
  });
}
