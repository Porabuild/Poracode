import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDiff, FolderOpen } from "lucide-react";
import { AppProvider } from "@/renderer/components/ui/provider";
import {
  HOVER_CLOSE_DELAY_MS,
  HOVER_OPEN_DELAY_MS,
  RailPreviewButton,
  RailPreviewGroup,
  useCloseRailCard,
  type RailTool,
} from "./ThreadToolRailButton";

const gitTool: RailTool = {
  id: "git",
  label: "Git",
  icon: FileDiff,
  active: false,
  activate: () => {},
};
const filesTool: RailTool = {
  id: "files",
  label: "Files",
  icon: FolderOpen,
  active: false,
  activate: () => {},
};

function GitBody({ onMount }: { onMount: () => void }) {
  useEffect(onMount, [onMount]);
  const closeCard = useCloseRailCard();
  return (
    <>
      <span>Git body</span>
      <button type="button" onClick={closeCard}>
        Hand off
      </button>
    </>
  );
}

function FilesBody() {
  return <input aria-label="Card input" />;
}

const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

function renderRail(props: { suppressed?: boolean } = {}) {
  const onMount = vi.fn<() => void>();
  const activate = vi.fn<() => void>();
  const activateFiles = vi.fn<() => void>();
  const element = (suppressed: boolean, mounted = true) => (
    <AppProvider>
      <div data-testid="outside">Outside</div>
      <textarea aria-label="Composer" />
      {mounted ? (
        <RailPreviewGroup suppressed={suppressed}>
          <RailPreviewButton
            tool={{ ...gitTool, activate }}
            id="rail-git"
            preview={<GitBody onMount={onMount} />}
          />
          <RailPreviewButton
            tool={{ ...filesTool, activate: activateFiles }}
            preview={<FilesBody />}
          />
        </RailPreviewGroup>
      ) : null}
    </AppProvider>
  );
  const view = render(element(props.suppressed ?? false));
  return {
    git: () => screen.getByRole("button", { name: "Git" }),
    files: () => screen.getByRole("button", { name: "Files" }),
    composer: screen.getByRole("textbox", { name: "Composer" }),
    outside: screen.getByTestId("outside"),
    onMount,
    activate,
    activateFiles,
    setSuppressed: (suppressed: boolean) => view.rerender(element(suppressed)),
    unmountRail: () => view.rerender(element(false, false)),
  };
}

const card = (name: string) => screen.findByRole("dialog", { name });
const queryCard = (name: string) => screen.queryByRole("dialog", { name });

afterEach(() => {
  delete document.documentElement.dataset.poracodeDragActive;
  vi.restoreAllMocks();
});

describe("RailPreviewButton", () => {
  it("opens a labelled non-modal card after the hover delay without moving focus", async () => {
    const { git, composer, onMount } = renderRail();
    act(() => composer.focus());
    expect(git()).toHaveAttribute("aria-haspopup", "dialog");
    expect(git()).toHaveAttribute("aria-expanded", "false");
    expect(git()).not.toHaveAttribute("aria-controls");
    expect(git()).not.toHaveAttribute("title");
    expect(git()).not.toHaveAttribute("aria-describedby");

    fireEvent.mouseEnter(git());
    expect(queryCard("Git")).toBeNull();
    expect(onMount).not.toHaveBeenCalled();

    const gitCard = await card("Git");
    expect(gitCard).toHaveTextContent("Git body");
    expect(gitCard.parentElement).toHaveAttribute("data-placement", "left");
    expect(git()).toHaveAttribute("aria-expanded", "true");
    expect(git().getAttribute("aria-controls")).toBe(gitCard.id);
    expect(onMount).toHaveBeenCalledOnce();
    expect(composer).toHaveFocus();
  });

  it("stays open across the gap into the card and closes after leaving both", async () => {
    const { git } = renderRail();
    fireEvent.mouseEnter(git());
    const gitCard = await card("Git");

    fireEvent.mouseLeave(git());
    await wait(HOVER_CLOSE_DELAY_MS / 2);
    fireEvent.mouseEnter(gitCard);
    await wait(HOVER_CLOSE_DELAY_MS + 50);
    expect(queryCard("Git")).toBeInTheDocument();

    fireEvent.mouseLeave(gitCard);
    await waitFor(() => expect(queryCard("Git")).toBeNull());
    expect(git()).toHaveAttribute("aria-expanded", "false");
  });

  it("switches to another rail button at once and keeps one card open", async () => {
    const { git, files } = renderRail();
    fireEvent.mouseEnter(git());
    await card("Git");

    fireEvent.mouseLeave(git());
    fireEvent.mouseEnter(files());
    expect(screen.getByRole("dialog", { name: "Files" })).toBeInTheDocument();
    await waitFor(() => expect(queryCard("Git")).toBeNull());
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("ignores touch hovers", async () => {
    const { git } = renderRail();
    fireEvent.pointerEnter(git(), { pointerType: "touch" });
    fireEvent.mouseEnter(git());
    await wait(HOVER_OPEN_DELAY_MS + 50);
    expect(queryCard("Git")).toBeNull();
  });

  it("keeps a card that holds focus open when the pointer leaves", async () => {
    const { files, git } = renderRail();
    fireEvent.mouseEnter(files());
    const filesCard = await card("Files");
    const input = screen.getByRole("textbox", { name: "Card input" });
    act(() => input.focus());

    fireEvent.mouseLeave(files());
    fireEvent.mouseEnter(filesCard);
    fireEvent.mouseLeave(filesCard);
    // Hovering another rail button does not discard the card being typed in.
    fireEvent.mouseEnter(git());
    await wait(HOVER_CLOSE_DELAY_MS + HOVER_OPEN_DELAY_MS + 50);
    expect(queryCard("Files")).toBeInTheDocument();
    expect(queryCard("Git")).toBeNull();
    expect(input).toHaveFocus();
  });

  it("opens on focus, enters the card with ArrowLeft, and returns with Escape", async () => {
    const { git } = renderRail();
    act(() => git().focus());
    const gitCard = await card("Git");

    fireEvent.keyDown(git(), { key: "ArrowLeft" });
    const handOff = screen.getByRole("button", { name: "Hand off" });
    expect(handOff).toHaveFocus();
    expect(queryCard("Git")).toBe(gitCard);

    fireEvent.keyDown(handOff, { key: "Escape" });
    await waitFor(() => expect(queryCard("Git")).toBeNull());
    expect(git()).toHaveFocus();
    await wait(HOVER_OPEN_DELAY_MS);
    expect(queryCard("Git")).toBeNull();
  });

  it("closes on Escape from the button and when focus leaves both", async () => {
    const { git, composer } = renderRail();
    act(() => git().focus());
    await card("Git");
    fireEvent.keyDown(git(), { key: "Escape" });
    await waitFor(() => expect(queryCard("Git")).toBeNull());
    expect(git()).toHaveFocus();

    act(() => git().blur());
    act(() => git().focus());
    await card("Git");
    act(() => composer.focus());
    await waitFor(() => expect(queryCard("Git")).toBeNull());
  });

  it("stays closed after a card action closes it even across focus restoration frames", async () => {
    const { git } = renderRail();
    act(() => git().focus());
    await card("Git");
    fireEvent.keyDown(git(), { key: "ArrowLeft" });
    const handOff = screen.getByRole("button", { name: "Hand off" });
    expect(handOff).toHaveFocus();

    fireEvent.click(handOff);
    await waitFor(() => expect(queryCard("Git")).toBeNull());
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    expect(queryCard("Git")).toBeNull();
  });

  it("closes on outside non-focusable pointerdown and null-relatedTarget blur when pointer is out", async () => {
    const { files, outside } = renderRail();
    fireEvent.mouseEnter(files());
    await card("Files");
    const input = screen.getByRole("textbox", { name: "Card input" });
    act(() => input.focus());

    fireEvent.pointerDown(outside);
    await waitFor(() => expect(queryCard("Files")).toBeNull());

    act(() => files().focus());
    await card("Files");
    fireEvent.keyDown(files(), { key: "ArrowLeft" });
    const reopenedInput = screen.getByRole("textbox", { name: "Card input" });
    expect(reopenedInput).toHaveFocus();

    fireEvent.blur(reopenedInput, { relatedTarget: null });
    await waitFor(() => expect(queryCard("Files")).toBeNull());
  });

  it("handles boundary Shift+Tab and Tab cleanly inside a card", async () => {
    const { git, files } = renderRail();
    act(() => git().focus());
    await card("Git");
    fireEvent.keyDown(git(), { key: "ArrowLeft" });
    const handOff = screen.getByRole("button", { name: "Hand off" });
    expect(handOff).toHaveFocus();

    fireEvent.keyDown(handOff, { key: "Shift", shiftKey: true });
    fireEvent.keyDown(handOff, { key: "Tab", shiftKey: true });
    await waitFor(() => expect(queryCard("Git")).toBeNull());
    expect(git()).toHaveFocus();

    act(() => {
      git().blur();
      git().focus();
    });
    await card("Git");
    fireEvent.keyDown(git(), { key: "ArrowLeft" });
    const reopenedHandOff = screen.getByRole("button", { name: "Hand off" });
    fireEvent.keyDown(reopenedHandOff, { key: "Tab" });
    await waitFor(() => expect(queryCard("Git")).toBeNull());
    expect(files()).toHaveFocus();

    await card("Files");
    fireEvent.keyDown(files(), { key: "ArrowLeft" });
    const input = screen.getByRole("textbox", { name: "Card input" });
    fireEvent.keyDown(input, { key: "Tab" });
    await waitFor(() => expect(queryCard("Files")).toBeNull());
    expect(files()).toHaveFocus();
  });

  it("closes an open card and runs the tool action on press", async () => {
    const { git, activate } = renderRail();
    fireEvent.mouseEnter(git());
    await card("Git");
    fireEvent.click(git());
    expect(activate).toHaveBeenCalledOnce();
    await waitFor(() => expect(queryCard("Git")).toBeNull());
  });

  it("stays closed while suppressed or during an app drag, and a drag closes an open card", async () => {
    const { git, setSuppressed, onMount } = renderRail({ suppressed: true });
    fireEvent.mouseEnter(git());
    act(() => git().focus());
    await wait(HOVER_OPEN_DELAY_MS + 100);
    expect(queryCard("Git")).toBeNull();
    expect(onMount).not.toHaveBeenCalled();
    act(() => git().blur());

    setSuppressed(false);
    fireEvent.mouseLeave(git());
    document.documentElement.dataset.poracodeDragActive = "true";
    fireEvent.mouseEnter(git());
    await wait(HOVER_OPEN_DELAY_MS + 50);
    expect(queryCard("Git")).toBeNull();
    delete document.documentElement.dataset.poracodeDragActive;

    fireEvent.mouseLeave(git());
    fireEvent.mouseEnter(git());
    await card("Git");
    setSuppressed(true);
    await waitFor(() => expect(queryCard("Git")).toBeNull());
    expect(git()).toHaveAttribute("aria-expanded", "false");
  });

  it("clears pending timers when the rail unmounts", async () => {
    const clearTimeout = vi.spyOn(window, "clearTimeout");
    const { git, unmountRail } = renderRail();
    fireEvent.mouseEnter(git());
    unmountRail();
    expect(clearTimeout).toHaveBeenCalled();
    await wait(HOVER_OPEN_DELAY_MS + 50);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
