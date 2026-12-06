import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { ThreadHandoffMenuButton } from "./ThreadHandoffMenuButton";

function setup(options: { provider?: boolean; machine?: boolean } = {}) {
  const onContinueInProvider = vi.fn<() => void>();
  const onMoveToMachine = vi.fn<() => void>();
  const view = render(
    <ThreadHandoffMenuButton
      canContinueInProvider={options.provider ?? true}
      canMoveToMachine={options.machine ?? true}
      onContinueInProvider={onContinueInProvider}
      onMoveToMachine={onMoveToMachine}
    />,
  );
  return { ...view, onContinueInProvider, onMoveToMachine };
}

afterEach(() => {
  vi.useRealTimers();
});

/** Pointer enters the trigger and the open delay elapses. */
async function hoverOpen(trigger: HTMLElement) {
  fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
  fireEvent.mouseEnter(trigger);
  await act(async () => {
    vi.advanceTimersByTime(150);
  });
}

function leave(element: HTMLElement) {
  fireEvent.pointerLeave(element, { pointerType: "mouse" });
  fireEvent.mouseLeave(element);
}

describe("ThreadHandoffMenuButton", () => {
  it("renders nothing when neither hand-off applies", () => {
    const { container } = setup({ provider: false, machine: false });
    expect(container).toBeEmptyDOMElement();
  });

  it("is the plain provider button when only the provider hand-off applies", () => {
    const { onContinueInProvider, onMoveToMachine } = setup({ machine: false });
    expect(screen.queryByRole("button", { name: "Hand off thread" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue in another provider" }));
    expect(onContinueInProvider).toHaveBeenCalledTimes(1);
    expect(onMoveToMachine).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens a menu on press and routes each item to its callback", async () => {
    const { onContinueInProvider, onMoveToMachine } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Hand off thread" }));
    const menu = await screen.findByRole("menu", { name: "Hand off thread" });
    expect(menu).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to another machine" }));
    expect(onMoveToMachine).toHaveBeenCalledTimes(1);
    expect(onContinueInProvider).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Hand off thread" }));
    await screen.findByRole("menu", { name: "Hand off thread" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Continue in another provider" }));
    expect(onContinueInProvider).toHaveBeenCalledTimes(1);
  });

  it("offers only the machine move when the provider hand-off is unavailable", async () => {
    setup({ provider: false });
    fireEvent.click(screen.getByRole("button", { name: "Hand off thread" }));
    await screen.findByRole("menu", { name: "Hand off thread" });
    expect(screen.getByRole("menuitem", { name: "Move to another machine" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Continue in another provider" })).toBeNull();
  });

  it("opens on hover after a short delay and closes once the pointer leaves", async () => {
    vi.useFakeTimers();
    setup();
    // Hover must not pull focus out of whatever the user is typing in.
    const draft = document.body.appendChild(document.createElement("textarea"));
    draft.focus();
    const trigger = screen.getByRole("button", { name: "Hand off thread" });
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    fireEvent.mouseEnter(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(149);
    });
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("menu", { name: "Hand off thread" })).toBeTruthy();
    expect(document.activeElement).toBe(draft);

    // Moving onto the popover keeps it open past the close delay.
    const popoverContent = screen.getByRole("menu").parentElement!;
    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(popoverContent);
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByRole("menu")).toBeTruthy();

    fireEvent.mouseLeave(popoverContent);
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryByRole("menu")).toBeNull();
    draft.remove();
  });

  it("does not open when the pointer leaves before the delay", async () => {
    vi.useFakeTimers();
    setup();
    const trigger = screen.getByRole("button", { name: "Hand off thread" });
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    fireEvent.mouseEnter(trigger);
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    fireEvent.mouseLeave(trigger);
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes a hover-opened menu once the pointer has left for the close delay", async () => {
    vi.useFakeTimers();
    setup();
    const trigger = screen.getByRole("button", { name: "Hand off thread" });
    await hoverOpen(trigger);
    expect(screen.getByRole("menu", { name: "Hand off thread" })).toBeTruthy();
    leave(trigger);
    await act(async () => {
      vi.advanceTimersByTime(149);
    });
    expect(screen.getByRole("menu")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps a click-opened menu open when the pointer leaves", async () => {
    vi.useFakeTimers();
    setup();
    const trigger = screen.getByRole("button", { name: "Hand off thread" });
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    fireEvent.mouseEnter(trigger);
    fireEvent.click(trigger);
    await act(async () => {
      vi.advanceTimersByTime(0);
    });
    expect(screen.getByRole("menu", { name: "Hand off thread" })).toBeTruthy();

    leave(trigger);
    const popoverContent = screen.getByRole("menu").parentElement!;
    fireEvent.mouseEnter(popoverContent);
    leave(popoverContent);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole("menu")).toBeTruthy();

    // Escape still closes it.
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await act(async () => {
      vi.advanceTimersByTime(0);
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps a keyboard-opened menu open when the pointer leaves", async () => {
    vi.useFakeTimers();
    setup();
    const trigger = screen.getByRole("button", { name: "Hand off thread" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyUp(trigger, { key: "Enter" });
    await act(async () => {
      vi.advanceTimersByTime(0);
    });
    expect(screen.getByRole("menu", { name: "Hand off thread" })).toBeTruthy();

    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    fireEvent.mouseEnter(trigger);
    leave(trigger);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("keeps a hover-opened menu open after the user presses inside it", async () => {
    vi.useFakeTimers();
    setup();
    const trigger = screen.getByRole("button", { name: "Hand off thread" });
    await hoverOpen(trigger);
    const menu = screen.getByRole("menu", { name: "Hand off thread" });
    const popoverContent = menu.parentElement!;
    fireEvent.mouseEnter(popoverContent);
    fireEvent.pointerDown(menu, { pointerType: "mouse" });

    leave(popoverContent);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("keeps a hover-opened menu open after the user presses its trigger", async () => {
    vi.useFakeTimers();
    setup();
    const trigger = screen.getByRole("button", { name: "Hand off thread" });
    await hoverOpen(trigger);
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.click(trigger);
    await act(async () => {
      vi.advanceTimersByTime(0);
    });

    leave(trigger);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole("menu")).toBeTruthy();
  });
});
