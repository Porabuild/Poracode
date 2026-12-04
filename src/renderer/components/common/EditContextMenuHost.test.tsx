import { createRef } from "react";
import { act, createEvent, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { MentionInput, type MentionInputHandle } from "@/renderer/components/composer/MentionInput";
import type { PromptSegment } from "@/shared/contracts";
import { DEFAULT_KEYBINDINGS } from "@/shared/keybindings";
import * as bridge from "@/renderer/bridge";
import * as clientRuntime from "@/renderer/clientRuntime";
import { useKeybindingStore } from "@/renderer/commands/keybindingStore";
import { ContextMenu } from "./ContextMenu";
import { EditContextMenuHost } from "./EditContextMenuHost";

afterEach(() => {
  vi.restoreAllMocks();
  document.documentElement.dataset.platform = "win32";
  window.getSelection()?.removeAllRanges();
  useKeybindingStore.setState({ keybindings: DEFAULT_KEYBINDINGS.keybindings });
});

describe("EditContextMenuHost", () => {
  it("opens the shared context menu with icons and Windows shortcuts on a text field", async () => {
    document.documentElement.dataset.platform = "win32";
    render(
      <>
        <input aria-label="Name" defaultValue="hello" />
        <EditContextMenuHost />
      </>,
    );

    const input = screen.getByRole("textbox", { name: "Name" });
    (input as HTMLInputElement).setSelectionRange(0, 5);
    const event = createEvent.contextMenu(input, { clientX: 40, clientY: 50 });
    fireEvent(input, event);

    expect(event.defaultPrevented).toBe(true);
    const copy = await screen.findByRole("menuitem", { name: "Copy" });
    expect(copy).toHaveTextContent("Ctrl+C");
    expect(copy.querySelector("svg")).not.toBeNull();
    expect(screen.getByRole("menuitem", { name: "Undo" })).toHaveTextContent("Ctrl+Z");
    expect(screen.getByRole("menuitem", { name: "Redo" })).toHaveTextContent("Ctrl+Y");
    expect(screen.getByRole("menuitem", { name: "Cut" })).toHaveTextContent("Ctrl+X");
    expect(screen.getByRole("menuitem", { name: "Paste" })).toHaveTextContent("Ctrl+V");
    expect(screen.getByRole("menuitem", { name: "Delete" }).querySelector("svg")).not.toBeNull();
    expect(screen.getByRole("menuitem", { name: "Select all" })).toHaveTextContent("Ctrl+A");
    expect(screen.getByRole("menuitem", { name: "Clear" }).querySelector("svg")).not.toBeNull();

    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: () => true,
    });
    const exec = vi.spyOn(document, "execCommand").mockReturnValue(true);
    fireEvent.click(copy);
    expect(exec).toHaveBeenCalledWith("copy");
  });

  it("drives MentionInput undo, redo, clear, and voice input through the right-click menu", async () => {
    document.documentElement.dataset.platform = "darwin";
    const mentionRef = createRef<MentionInputHandle>();
    let recording = false;
    const toggleVoice = vi.fn<() => boolean>(() => {
      recording = !recording;
      return true;
    });
    const voiceInputRef = {
      current: {
        toggle: toggleVoice,
        canToggle: () => true,
        isActive: () => recording,
      },
    };

    render(
      <>
        <MentionInput
          ref={mentionRef}
          placeholder="Send a message..."
          projectLocation={undefined}
          onTextChange={vi.fn<(hasText: boolean) => void>()}
          onSubmit={vi.fn<(segments: PromptSegment[]) => void>()}
          voiceInputRef={voiceInputRef}
        />
        <EditContextMenuHost />
      </>,
    );

    const editor = screen.getByRole("textbox");
    act(() => {
      mentionRef.current?.insertText("draft message");
    });
    expect(mentionRef.current?.serialize()).toBe("draft message");

    fireEvent(editor, createEvent.contextMenu(editor, { clientX: 20, clientY: 20 }));

    const voiceItem = await screen.findByRole("menuitem", { name: "Start voice input" });
    expect(voiceItem).toHaveTextContent("⌘⇧D");
    const undoItem = screen.getByRole("menuitem", { name: "Undo" });
    expect(undoItem).toHaveTextContent("⌘Z");
    expect(undoItem).not.toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitem", { name: "Redo" })).toHaveTextContent("⌘⇧Z");
    expect(screen.getByRole("menuitem", { name: "Redo" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitem", { name: "Paste as plain text" })).toHaveTextContent("⌘⇧V");

    fireEvent.click(undoItem);
    expect(mentionRef.current?.serialize()).toBe("");

    fireEvent(editor, createEvent.contextMenu(editor, { clientX: 20, clientY: 20 }));
    const redoItem = await screen.findByRole("menuitem", { name: "Redo" });
    expect(redoItem).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(redoItem);
    expect(mentionRef.current?.serialize()).toBe("draft message");

    fireEvent(editor, createEvent.contextMenu(editor, { clientX: 20, clientY: 20 }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Clear" }));
    expect(mentionRef.current?.serialize()).toBe("");

    fireEvent(editor, createEvent.contextMenu(editor, { clientX: 20, clientY: 20 }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Undo" }));
    expect(mentionRef.current?.serialize()).toBe("draft message");

    fireEvent(editor, createEvent.contextMenu(editor, { clientX: 20, clientY: 20 }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Start voice input" }));
    expect(toggleVoice).toHaveBeenCalledOnce();

    fireEvent(editor, createEvent.contextMenu(editor, { clientX: 20, clientY: 20 }));
    expect(await screen.findByRole("menuitem", { name: "Stop voice input" })).toBeInTheDocument();
  });

  it("uses Ctrl+Shift+Z for Redo on Linux, renders separators, and honors rebound voice shortcuts", async () => {
    delete document.documentElement.dataset.platform;
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    useKeybindingStore.setState({
      keybindings: [{ command: "composer.start-dictation", key: "Alt+V" }],
    });
    const voiceInputRef = {
      current: {
        toggle: () => true,
        canToggle: () => true,
        isActive: () => false,
      },
    };

    render(
      <>
        <MentionInput
          placeholder="Send a message..."
          projectLocation={undefined}
          onTextChange={vi.fn<(hasText: boolean) => void>()}
          onSubmit={vi.fn<(segments: PromptSegment[]) => void>()}
          voiceInputRef={voiceInputRef}
        />
        <EditContextMenuHost />
      </>,
    );

    const editor = screen.getByRole("textbox");
    fireEvent(editor, createEvent.contextMenu(editor, { clientX: 20, clientY: 20 }));

    expect(await screen.findByRole("menuitem", { name: "Redo" })).toHaveTextContent("Ctrl+Shift+Z");
    expect(screen.getByRole("menuitem", { name: "Start voice input" })).toHaveTextContent("Alt+V");
    expect(screen.getAllByRole("separator").length).toBeGreaterThanOrEqual(3);
  });

  it("shows platform-native Emoji shortcuts on macOS and Windows desktop clients", async () => {
    vi.spyOn(clientRuntime, "hasAnyClientBridge").mockReturnValue(true);
    vi.spyOn(clientRuntime, "hasClientCapability").mockReturnValue(true);
    vi.spyOn(bridge, "readBridge").mockReturnValue({
      showEmojiPanel: async () => undefined,
    } as unknown as ReturnType<typeof bridge.readBridge>);
    render(
      <>
        <input aria-label="Search" defaultValue="abc" />
        <EditContextMenuHost />
      </>,
    );
    const input = screen.getByRole("textbox", { name: "Search" });

    document.documentElement.dataset.platform = "darwin";
    fireEvent(input, createEvent.contextMenu(input, { clientX: 10, clientY: 10 }));
    expect(await screen.findByRole("menuitem", { name: "Emoji" })).toHaveTextContent("⌃⌘Space");

    document.documentElement.dataset.platform = "win32";
    fireEvent(input, createEvent.contextMenu(input, { clientX: 12, clientY: 12 }));
    expect(await screen.findByRole("menuitem", { name: "Emoji" })).toHaveTextContent("Win+.");
  });

  it("does not replace a menu that already handled the click", async () => {
    render(
      <>
        <ContextMenu
          items={[{ id: "rename", label: "Rename" }]}
          onAction={vi.fn<(key: string) => void>()}
        >
          <button type="button">Thread</button>
        </ContextMenu>
        <EditContextMenuHost />
      </>,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "Thread" }));

    expect(await screen.findByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Cut" })).not.toBeInTheDocument();
  });

  it("does not open from a touch-only pointer", async () => {
    const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: query.includes("coarse"),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }));
    try {
      render(
        <>
          <p>Selectable note</p>
          <EditContextMenuHost />
        </>,
      );

      const event = createEvent.contextMenu(screen.getByText("Selectable note"));
      fireEvent(screen.getByText("Selectable note"), event);

      expect(event.defaultPrevented).toBe(false);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    } finally {
      matchMedia.mockRestore();
    }
  });
});
