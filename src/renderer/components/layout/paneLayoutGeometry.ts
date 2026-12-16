import type { PaneLayout } from "@/shared/paneLayout";

/** Pane touching the top-right corner of the layout tree. */
export function topRightPaneId(layout: PaneLayout): string {
  let node = layout;
  while (node.kind === "split") {
    node = node.axis === "vertical" ? node.children[node.children.length - 1]! : node.children[0];
  }
  return node.paneId;
}
