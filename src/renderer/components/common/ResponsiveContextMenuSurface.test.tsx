// @vitest-environment jsdom
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ResponsiveContextMenuSurface } from "./ResponsiveContextMenuSurface";

vi.mock("./ResponsiveMenuSurface", () => ({
  useResponsiveMenu: () => ({ mobile: true }),
  ResponsiveMenuSurface: (props: { isOpen: boolean; label: string; children: React.ReactNode }) =>
    props.isOpen ? (
      <div role="dialog" aria-label={props.label}>
        {props.children}
      </div>
    ) : null,
}));

describe("ResponsiveContextMenuSurface", () => {
  it("closes both the submenu and root sheet when selecting a compact submenu action", () => {
    const onAction = vi.fn<(key: string) => void>();

    function Harness() {
      const [position, setPosition] = useState<{ x: number; y: number } | null>({ x: 10, y: 20 });
      return (
        <ResponsiveContextMenuSurface
          position={position}
          label="PR actions"
          items={[
            {
              type: "submenu",
              id: "merge",
              label: "Merge",
              items: [{ id: "merge:squash", label: "Squash and merge" }],
            },
          ]}
          onAction={onAction}
          onClose={() => setPosition(null)}
        />
      );
    }

    render(<Harness />);

    expect(screen.getByRole("dialog", { name: "PR actions" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    expect(screen.getByRole("dialog", { name: "Merge" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Squash and merge" }));
    expect(onAction).toHaveBeenCalledWith("merge:squash");
    expect(screen.queryByRole("dialog", { name: "Merge" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "PR actions" })).toBeNull();
  });
});
