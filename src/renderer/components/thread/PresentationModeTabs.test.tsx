import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { dynamicActivate } from "@/renderer/i18n/i18n";
import type { ThreadPresentationMode } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { PresentationModeTabs } from "./PresentationModeTabs";

function renderTabs(overrides: {
  presentationMode?: ThreadPresentationMode;
  supportsGui?: boolean;
  supportsTerminal?: boolean;
  compact?: boolean;
  onChange?: (next: ThreadPresentationMode) => void;
}) {
  return render(
    <PresentationModeTabs
      presentationMode={overrides.presentationMode ?? "gui"}
      supportsGui={overrides.supportsGui ?? true}
      supportsTerminal={overrides.supportsTerminal ?? true}
      onChange={overrides.onChange ?? (() => undefined)}
      {...(overrides.compact === undefined ? {} : { compact: overrides.compact })}
    />,
  );
}

describe("PresentationModeTabs", () => {
  it.each([
    ["ja", "チャット", "CLI"],
    ["vi", "Trò chuyện", "CLI"],
    ["pl", "Czat", "interfejs wiersza polecenia"],
  ] as const)("sizes each %s label independently", async (locale, chat, cli) => {
    await dynamicActivate(locale);
    try {
      const wide = renderTabs({});
      expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([chat, cli]);
      expect(screen.getByRole("tablist")).toHaveClass(
        "whitespace-nowrap",
        "[&_[data-tab-id]]:flex-auto",
        "[&_[data-tab-id]]:min-w-[68px]",
      );
      for (const tab of screen.getAllByRole("tab")) expect(tab).not.toHaveClass("flex-1");
      wide.unmount();
      const small = renderTabs({ compact: true, presentationMode: "terminal" });
      expect(screen.getByText(cli)).toHaveClass("whitespace-nowrap");
      small.unmount();
    } finally {
      await dynamicActivate("en");
    }
  });
  it("renders the wide two-tab switcher in the regular layout", () => {
    renderTabs({});

    expect(screen.getByRole("tablist")).toHaveClass("w-max", "whitespace-nowrap", "shrink-0");
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Chat", "CLI"]);
    expect(screen.queryByRole("button", { name: "Chat" })).toBeNull();
    expect(screen.queryByRole("button", { name: "CLI" })).toBeNull();
  });

  it("collapses to one current-mode toggle that switches the opposite surface", () => {
    const onChange = vi.fn<(next: ThreadPresentationMode) => void>();
    const view = renderTabs({ compact: true, onChange });

    const chatToggle = screen.getByRole("button", { name: "Thread mode: Chat" });
    expect(chatToggle).not.toHaveAttribute("aria-pressed");
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    fireEvent.click(chatToggle);
    expect(onChange).toHaveBeenCalledExactlyOnceWith("terminal");

    view.rerender(
      <PresentationModeTabs
        presentationMode="terminal"
        supportsGui
        supportsTerminal
        compact
        onChange={onChange}
      />,
    );
    const cliToggle = screen.getByRole("button", { name: "Thread mode: CLI" });
    expect(cliToggle).not.toHaveAttribute("aria-pressed");
    fireEvent.click(cliToggle);
    expect(onChange).toHaveBeenLastCalledWith("gui");
  });

  it("disables the compact Chat toggle when CLI is unsupported", () => {
    renderTabs({ compact: true, supportsTerminal: false });
    expect(screen.getByRole("button", { name: "Thread mode: Chat" })).toBeDisabled();
  });

  it("disables the compact CLI toggle when Chat is unsupported", () => {
    renderTabs({ compact: true, presentationMode: "terminal", supportsGui: false });
    expect(screen.getByRole("button", { name: "Thread mode: CLI" })).toBeDisabled();
  });
});
