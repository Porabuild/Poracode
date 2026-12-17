import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { MobileTerminalAccessory } from "./MobileTerminalAccessory";

const { sendTerminalInput, toastDanger } = vi.hoisted(() => ({
  sendTerminalInput: vi.fn<(id: string, data: string) => boolean>(),
  toastDanger: vi.fn<(message: string) => void>(),
}));
vi.mock("@/renderer/components/terminal/terminalInputQueue", () => ({ sendTerminalInput }));
vi.mock("@heroui/react", () => ({ toast: { danger: toastDanger } }));

describe("MobileTerminalAccessory", () => {
  beforeEach(() => {
    sendTerminalInput.mockReset().mockReturnValue(true);
    toastDanger.mockReset();
  });

  it("does not render a software-keyboard launcher", () => {
    render(<MobileTerminalAccessory terminalId="term-1" />);

    expect(screen.queryByLabelText("Terminal input")).not.toBeInTheDocument();
  });

  it("reports a missing terminal queue", () => {
    sendTerminalInput.mockReturnValue(false);
    render(<MobileTerminalAccessory terminalId="term-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Tab" }));
    expect(toastDanger).toHaveBeenCalledWith(
      "Terminal input failed. Some input may not have reached the shell. Reopen the terminal before typing again.",
    );
  });

  it("forwards Ctrl+T and Ctrl+Tab sequences", () => {
    render(<MobileTerminalAccessory terminalId="term-1" />);

    fireEvent.click(screen.getByRole("button", { name: "^" }));
    fireEvent.click(screen.getByRole("button", { name: "T" }));
    fireEvent.click(screen.getByRole("button", { name: "^" }));
    fireEvent.click(screen.getByRole("button", { name: "Tab" }));

    expect(sendTerminalInput).toHaveBeenCalledWith("term-1", "\x14");
    expect(sendTerminalInput).toHaveBeenCalledWith("term-1", "\x1b[9;5u");
  });

  it("toggles focus on the active terminal textarea via the keyboard button", () => {
    const host = document.createElement("div");
    host.className = "m-terminal-page__surface";
    const textarea = document.createElement("textarea");
    textarea.className = "xterm-helper-textarea";
    host.append(textarea);
    document.body.append(host);

    try {
      render(<MobileTerminalAccessory terminalId="term-1" />);
      const toggle = screen.getByRole("button", { name: "Show keyboard" });
      expect(document.activeElement).not.toBe(textarea);

      fireEvent.click(toggle);
      expect(document.activeElement).toBe(textarea);

      fireEvent.click(toggle);
      expect(document.activeElement).not.toBe(textarea);
    } finally {
      host.remove();
    }
  });

  it("targets the matching data-terminal-id textarea across multi-tab surfaces and prevents focus steal on pointerDown", () => {
    const surface = document.createElement("div");
    surface.className = "m-terminal-page__surface";
    const pane1 = document.createElement("div");
    pane1.setAttribute("data-terminal-id", "term-1");
    const ta1 = document.createElement("textarea");
    ta1.className = "xterm-helper-textarea";
    pane1.append(ta1);

    const pane2 = document.createElement("div");
    pane2.setAttribute("data-terminal-id", "term-2");
    const ta2 = document.createElement("textarea");
    ta2.className = "xterm-helper-textarea";
    pane2.append(ta2);

    surface.append(pane1, pane2);
    document.body.append(surface);

    try {
      render(<MobileTerminalAccessory terminalId="term-2" />);
      const toggle = screen.getByRole("button", { name: "Show keyboard" });

      const pointerDownEvent = new Event("pointerdown", { bubbles: true, cancelable: true });
      toggle.dispatchEvent(pointerDownEvent);
      expect(pointerDownEvent.defaultPrevented).toBe(true);

      fireEvent.click(toggle);
      expect(document.activeElement).toBe(ta2);
      expect(document.activeElement).not.toBe(ta1);

      fireEvent.click(toggle);
      expect(document.activeElement).not.toBe(ta2);
    } finally {
      surface.remove();
    }
  });
});
