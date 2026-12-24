import { useLayoutEffect, useState, useSyncExternalStore, type RefObject } from "react";
import type { LegendListRef } from "@legendapp/list/react";

/** Counts height announcements. Subscribing counts too, because row heights
 * restored in a layout effect are announced before React subscribes. */
function createHeightRevisionStore(listRef: RefObject<LegendListRef | null>) {
  let revision = 0;
  return {
    getSnapshot: () => revision,
    subscribe: (notify: () => void) => {
      const announce = () => {
        revision += 1;
        notify();
      };
      const unsubscribe = listRef.current?.getState().listen("totalSize", announce);
      announce();
      return () => unsubscribe?.();
    },
  };
}

/** Reports each new list height once the DOM has it, before the browser paints.
 *
 * LegendList announces `totalSize` before React commits the matching height, so
 * a direct listener reads the previous scroll range. The list renders that
 * height through `useSyncExternalStore`. Reading the same signal the same way
 * joins its commit, and layout effects run after every DOM change in a commit.
 *
 * Render it next to the list, not around it, so a height change never
 * re-renders the transcript. */
export function ContentSizeCommitSignal({
  listRef,
  onCommit,
}: {
  listRef: RefObject<LegendListRef | null>;
  /** Receives a number that rises with every announced height. */
  onCommit: (revision: number) => void;
}) {
  const [store] = useState(() => createHeightRevisionStore(listRef));
  const revision = useSyncExternalStore(store.subscribe, store.getSnapshot);
  // A replaced callback must also see the current layout, so it is a dependency.
  useLayoutEffect(() => {
    onCommit(revision);
  }, [onCommit, revision]);
  return null;
}
