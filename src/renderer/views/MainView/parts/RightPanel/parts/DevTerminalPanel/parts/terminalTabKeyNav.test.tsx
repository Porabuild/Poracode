import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { handleTerminalTabArrowKeys } from "./terminalTabKeyNav";

function Tabs(props: {
  orientation: "horizontal" | "vertical";
  selected: string;
  onSelect: (id: string) => void;
}) {
  const ids = ["a", "b", "c"];
  return (
    <div role="tablist">
      {ids.map((id) => (
        <div
          key={id}
          role="tab"
          aria-selected={props.selected === id}
          tabIndex={props.selected === id ? 0 : -1}
          onKeyDown={(event) =>
            handleTerminalTabArrowKeys(event, {
              orientation: props.orientation,
              tabIds: ids,
              currentId: props.selected,
              onSelect: props.onSelect,
            })
          }
        >
          {id}
        </div>
      ))}
    </div>
  );
}

describe("handleTerminalTabArrowKeys", () => {
  it("moves selection and focus with the vertical arrows and wraps", () => {
    const onSelect = vi.fn<(id: string) => void>();
    render(<Tabs orientation="vertical" selected="a" onSelect={onSelect} />);
    fireEvent.keyDown(screen.getByText("a"), { key: "ArrowDown" });
    expect(onSelect).toHaveBeenLastCalledWith("b");
    expect(document.activeElement).toBe(screen.getByText("b"));
    fireEvent.keyDown(screen.getByText("a"), { key: "ArrowUp" });
    expect(onSelect).toHaveBeenLastCalledWith("c");
  });

  it("uses left/right for horizontal lists and ignores the other axis", () => {
    const onSelect = vi.fn<(id: string) => void>();
    render(<Tabs orientation="horizontal" selected="a" onSelect={onSelect} />);
    fireEvent.keyDown(screen.getByText("a"), { key: "ArrowDown" });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByText("a"), { key: "ArrowRight" });
    expect(onSelect).toHaveBeenLastCalledWith("b");
    fireEvent.keyDown(screen.getByText("a"), { key: "End" });
    expect(onSelect).toHaveBeenLastCalledWith("c");
  });
});
