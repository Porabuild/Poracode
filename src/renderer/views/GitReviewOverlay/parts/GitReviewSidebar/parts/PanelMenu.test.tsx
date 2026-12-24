import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import type { PanelAction } from "./PanelActionPopover";
import { PanelMenu } from "./PanelMenu";

const action = (id: string, overrides: Partial<PanelAction> = {}): PanelAction => ({
  id,
  label: id,
  icon: null,
  onAction: vi.fn<() => void>(),
  ...overrides,
});

describe("PanelMenu", () => {
  it("divides only the groups that have actions and runs the chosen one", async () => {
    const refresh = action("Refresh");
    const close = action("Close");
    renderWithI18n(<PanelMenu label="Options" groups={[[refresh], [], [close]]} />);
    fireEvent.click(screen.getByRole("button", { name: "Options" }));

    const menu = await screen.findByRole("menu", { name: "Options" });
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(2);
    expect(within(menu).getAllByRole("separator")).toHaveLength(1);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Close" }));
    expect(close.onAction).toHaveBeenCalledOnce();
    expect(refresh.onAction).not.toHaveBeenCalled();
  });

  it("does not run a disabled action", async () => {
    const merge = action("Merge", { isDisabled: true });
    renderWithI18n(<PanelMenu label="Options" groups={[[merge]]} />);
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Merge" }));
    expect(merge.onAction).not.toHaveBeenCalled();
  });

  it("renders nothing without actions", () => {
    renderWithI18n(<PanelMenu label="Options" groups={[[], []]} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
