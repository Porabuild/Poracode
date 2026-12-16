import { describe, expect, it } from "vitest";
import { buildPaneLayoutFromLegacy, type PaneLayout } from "@/shared/paneLayout";
import { topRightPaneId } from "./paneLayoutGeometry";

describe("topRightPaneId", () => {
  it("handles a single leaf pane", () => {
    const layout: PaneLayout = { kind: "leaf", paneId: "a" };
    expect(topRightPaneId(layout)).toBe("a");
  });

  it("identifies top-right pane across vertical splits", () => {
    const layout = buildPaneLayoutFromLegacy(["a", "b", "c"]);
    expect(topRightPaneId(layout)).toBe("c");
  });

  it("identifies top-right pane across horizontal and nested splits", () => {
    const layout: PaneLayout = {
      kind: "split",
      axis: "vertical",
      children: [
        { kind: "leaf", paneId: "a" },
        {
          kind: "split",
          axis: "horizontal",
          children: [
            { kind: "leaf", paneId: "b" },
            { kind: "leaf", paneId: "c" },
          ],
        },
      ],
    };
    expect(topRightPaneId(layout)).toBe("b");
  });

  it("walks horizontal root split to top row before vertical right child", () => {
    const layout = buildPaneLayoutFromLegacy(["a", "b", "c", "d"], [2, 2]);
    expect(topRightPaneId(layout)).toBe("b");
  });
});
