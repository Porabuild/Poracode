import { useLayoutEffect, useState, useSyncExternalStore, type RefObject } from "react";
import type { LegendListRef } from "@legendapp/list/react";

function createTotalSizeStore(listRef: RefObject<LegendListRef | null>) {
  let totalSize: number | undefined;
  return {
    getSnapshot: () => totalSize,
    subscribe: (notify: () => void) =>
      listRef.current?.getState().listen("totalSize", (next) => {
        totalSize = next;
        notify();
      }) ?? (() => {}),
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
  /** The committed row height, or undefined before the list announces one. */
  onCommit: (totalSize: number | undefined) => void;
}) {
  const [store] = useState(() => createTotalSizeStore(listRef));
  const totalSize = useSyncExternalStore(store.subscribe, store.getSnapshot);
  // A replaced callback must also see the current layout, so it is a dependency.
  useLayoutEffect(() => {
    onCommit(totalSize);
  }, [onCommit, totalSize]);
  return null;
}
