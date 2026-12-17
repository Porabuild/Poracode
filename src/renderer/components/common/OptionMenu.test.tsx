import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LARGE_DROPDOWN_VIRTUALIZATION_THRESHOLD,
  VIRTUALIZED_MENU_DROPDOWN_ITEM_CLASS,
} from "./dropdownVirtualization";
import { OptionMenu } from "./OptionMenu";

describe("OptionMenu", () => {
  afterEach(() => {
    delete (window as unknown as { poracode?: unknown }).poracode;
  });

  it("opens a bottom drawer with large tap targets in a remote/mobile session", async () => {
    // isRemoteSession() keys off window.poracode.appVersion === "remote".
    (window as unknown as { poracode?: unknown }).poracode = { appVersion: "remote" };
    const onChange = vi.fn<(value: string) => void>();

    render(
      <OptionMenu
        value="a"
        options={[
          { id: "a", label: "Alpha" },
          { id: "b", label: "Beta" },
        ]}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /select/i }));

    // The mobile path renders a drawer dialog with .m-sheet-action rows rather
    // than the desktop popover listbox.
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    const beta = screen.getByText("Beta");
    expect(beta.closest("button")?.className).toContain("m-sheet-action");

    fireEvent.click(beta);
    expect(onChange).toHaveBeenCalledWith("b");
  });

  it("defers menu item rendering until opened", async () => {
    const onChange = vi.fn<(value: string) => void>();

    render(
      <OptionMenu
        value="a"
        options={[
          { id: "a", label: "Alpha" },
          { id: "b", label: "Beta" },
        ]}
        onChange={onChange}
      />,
    );

    expect(screen.queryByText("Beta")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /select/i }));

    fireEvent.click(await screen.findByText("Beta"));

    expect(onChange).toHaveBeenCalledWith("b");
  });

  it("pins virtualized rows to the configured menu height and sets an explicit popover width", async () => {
    render(
      <OptionMenu
        value="value-1"
        options={Array.from(
          { length: LARGE_DROPDOWN_VIRTUALIZATION_THRESHOLD + 1 },
          (_, index) => ({
            id: `value-${index + 1}`,
            label: `Value ${index + 1}`,
          }),
        )}
        onChange={vi.fn<(value: string) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /select/i }));

    const listbox = await screen.findByRole("listbox", { name: "Options" });
    expect(listbox.className).toContain(VIRTUALIZED_MENU_DROPDOWN_ITEM_CLASS);
    expect(listbox.className).toContain("overflow-x-hidden");
    expect(listbox.closest(".popover")?.className).toContain("w-64");
  });

  it("exposes option descriptions cleanly for screen readers and mobile drawers without inline desktop clutter", async () => {
    const description = "The lead plans and reviews; a cheaper sidekick explores and builds.";
    const options = [{ id: "pair", label: "Lead + Sidekick", description }];

    const { unmount } = render(
      <OptionMenu value="" placeholder="New crew" options={options} onChange={() => {}} />,
    );
    fireEvent.click(document.querySelector('button[aria-label="New crew"]')!);
    const desktopOption = await screen.findByRole("option", { name: "Lead + Sidekick" });
    expect(desktopOption.querySelector('[data-slot="label"]')).toHaveTextContent("Lead + Sidekick");
    expect(desktopOption.querySelector(".sr-only")).toHaveTextContent(description);
    expect(desktopOption).toHaveAccessibleDescription(description);
    unmount();

    (window as unknown as { poracode?: unknown }).poracode = { appVersion: "remote" };
    render(<OptionMenu value="" placeholder="New crew" options={options} onChange={() => {}} />);
    fireEvent.click(document.querySelector('button[aria-label="New crew"]')!);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Lead + Sidekick");
    expect(dialog).toHaveTextContent(description);
  });

  it("opens an accessible tooltip on keyboard focus and dismisses it with Escape before closing the menu", async () => {
    const firstDescription = "The lead plans and reviews; a cheaper sidekick explores and builds.";
    const secondDescription =
      "A scout maps the code, a builder implements and verifies, and a reviewer checks the diff.";
    render(
      <OptionMenu
        value=""
        placeholder="New crew"
        options={[
          { id: "pair", label: "Lead + Sidekick", description: firstDescription },
          { id: "ship", label: "Ship crew", description: secondDescription },
        ]}
        onChange={() => {}}
      />,
    );

    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="New crew"]')!;
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "Enter", code: "Enter" });
    fireEvent.keyUp(trigger, { key: "Enter", code: "Enter" });

    const listbox = await screen.findByRole("listbox", { name: "Options" });
    act(() => listbox.focus());
    if (!document.activeElement?.closest('[role="option"]')) {
      fireEvent.keyDown(listbox, { key: "ArrowDown", code: "ArrowDown" });
      fireEvent.keyUp(listbox, { key: "ArrowDown", code: "ArrowDown" });
    }
    const activeOption =
      (document.activeElement?.closest('[role="option"]') as HTMLElement | null) ??
      screen.getByRole("option", { name: "Lead + Sidekick" });
    const firstTooltip = await screen.findByRole("tooltip");
    expect(firstTooltip).toHaveTextContent(
      activeOption.getAttribute("aria-label") === "Ship crew"
        ? secondDescription
        : firstDescription,
    );
    expect(firstTooltip.closest('[inert], [aria-hidden="true"]')).toBeNull();

    fireEvent.keyDown(activeOption, { key: "Escape", code: "Escape" });
    await vi.waitFor(() => {
      expect(screen.queryByRole("tooltip")).toBeNull();
    });
    expect(screen.getByRole("listbox", { name: "Options" })).toBeInTheDocument();
  });
});
