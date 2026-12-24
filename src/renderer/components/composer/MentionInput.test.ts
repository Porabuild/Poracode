import { keyDownAt } from "@/renderer/testUtils/keyboard";
import { createElement, createRef } from "react";
import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Globe, Monitor, Users } from "lucide-react";
import type { PromptSegment } from "@/shared/contracts";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { initializeAdaptiveLayout, resetAdaptiveLayoutForTest } from "@/renderer/adaptiveLayout";
import {
  buildMentionResults,
  MentionInput,
  type McpMentionItem,
  type MentionInputHandle,
  type PluginMentionItem,
  type ThreadMentionItem,
} from "./MentionInput";

vi.mock("./MentionPopover", () => ({ MentionPopover: () => null }));

function typeMention(query: string) {
  const editor = screen.getByRole("textbox");
  const text = document.createTextNode(`@${query}`);
  editor.appendChild(text);
  const range = document.createRange();
  range.setStart(text, text.length);
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent.input(editor);
  return editor;
}

describe("buildMentionResults", () => {
  const fileResults = [{ type: "file" as const, path: "README.md", name: "README.md" }];

  const browser: McpMentionItem = {
    id: "browser",
    name: "Browser",
    icon: Globe,
    detail: "MCP server",
    enabled: false,
  };
  const crossagents: McpMentionItem = {
    id: "crossagents",
    name: "Crossagents",
    icon: Users,
    detail: "MCP server",
    enabled: true,
  };
  const computerUse: McpMentionItem = {
    id: "computer-use",
    name: "Computer Use",
    icon: Monitor,
    detail: "Computer Use",
    enabled: true,
  };
  const github: PluginMentionItem = {
    id: "github",
    name: "GitHub",
    detail: "Plugin",
    command: {
      id: "github",
      label: "GitHub",
      skillName: "github",
      skillPath: "C:\\plugins\\github\\skills\\github\\SKILL.md",
      skillInvocation: "$github",
      skillProvider: "GitHub",
      skillScope: "global",
      pluginId: "github",
      pluginName: "GitHub",
    },
  };

  it("shows a plugin as one result before its underlying MCP and files", () => {
    expect(buildMentionResults(fileResults, "git", [browser], [github])).toEqual([
      {
        type: "plugin",
        path: "github",
        name: "GitHub",
        detail: "Plugin",
        command: github.command,
      },
      ...fileResults,
    ]);
  });

  it("shows Browser when typing an empty @ mention", () => {
    expect(buildMentionResults(fileResults, "", [browser])).toEqual([
      {
        type: "mcp",
        path: "browser",
        name: "Browser",
        icon: Globe,
        detail: "MCP server",
        enabled: false,
      },
      ...fileResults,
    ]);
  });

  it("shows Browser when the query matches browser", () => {
    expect(buildMentionResults(fileResults, "browser", [browser])).toEqual([
      {
        type: "mcp",
        path: "browser",
        name: "Browser",
        icon: Globe,
        detail: "MCP server",
        enabled: false,
      },
      ...fileResults,
    ]);
  });

  it("does not show any MCP mention when the list is empty", () => {
    expect(buildMentionResults(fileResults, "browser", [])).toEqual(fileResults);
    expect(buildMentionResults(fileResults, "browser")).toEqual(fileResults);
  });

  it("filters MCP mentions by case-insensitive name prefix", () => {
    // "browser" does not prefix-match "Crossagents" / "Computer Use".
    expect(
      buildMentionResults(fileResults, "browser", [browser, crossagents, computerUse]),
    ).toEqual([
      {
        type: "mcp",
        path: "browser",
        name: "Browser",
        icon: Globe,
        detail: "MCP server",
        enabled: false,
      },
      ...fileResults,
    ]);
  });

  it("shows Crossagents when the query matches crossagents", () => {
    expect(buildMentionResults(fileResults, "cross", [browser, crossagents])).toEqual([
      {
        type: "mcp",
        path: "crossagents",
        name: "Crossagents",
        icon: Users,
        detail: "MCP server",
        enabled: true,
      },
      ...fileResults,
    ]);
  });

  it("shows Computer Use when the query matches", () => {
    expect(buildMentionResults(fileResults, "computer", [computerUse])).toEqual([
      {
        type: "mcp",
        path: "computer-use",
        name: "Computer Use",
        icon: Monitor,
        detail: "Computer Use",
        enabled: true,
      },
      ...fileResults,
    ]);
  });

  it("matches a stable alias while preserving the localized display name", () => {
    const localizedServer: McpMentionItem = {
      id: "figma-id",
      name: "Фигма",
      searchAliases: ["Figma"],
      icon: Monitor,
      detail: "Фигма",
      enabled: true,
    };

    expect(buildMentionResults([], "fig", [localizedServer])).toEqual([
      {
        type: "mcp",
        path: "figma-id",
        name: "Фигма",
        icon: Monitor,
        detail: "Фигма",
        enabled: true,
      },
    ]);
  });

  it("preserves the caller's order for an empty @ mention", () => {
    expect(buildMentionResults(fileResults, "", [browser, crossagents, computerUse])).toEqual([
      {
        type: "mcp",
        path: "browser",
        name: "Browser",
        icon: Globe,
        detail: "MCP server",
        enabled: false,
      },
      {
        type: "mcp",
        path: "crossagents",
        name: "Crossagents",
        icon: Users,
        detail: "MCP server",
        enabled: true,
      },
      {
        type: "mcp",
        path: "computer-use",
        name: "Computer Use",
        icon: Monitor,
        detail: "Computer Use",
        enabled: true,
      },
      ...fileResults,
    ]);
  });

  it("orders thread mentions after MCPs, matches titles by substring, and caps them", () => {
    const threads: ThreadMentionItem[] = Array.from({ length: 6 }, (_, index) => ({
      threadId: `thread-${index}`,
      title: `Old discussion ${index}`,
      updatedAt: `2026-08-${String(29 - index).padStart(2, "0")}T00:00:00.000Z`,
    }));
    expect(buildMentionResults(fileResults, "discussion", [browser], [github], threads)).toEqual([
      {
        type: "thread",
        path: "thread-0",
        name: "Old discussion 0",
        detail: "thread-0",
      },
      {
        type: "thread",
        path: "thread-1",
        name: "Old discussion 1",
        detail: "thread-1",
      },
      {
        type: "thread",
        path: "thread-2",
        name: "Old discussion 2",
        detail: "thread-2",
      },
      {
        type: "thread",
        path: "thread-3",
        name: "Old discussion 3",
        detail: "thread-3",
      },
      {
        type: "thread",
        path: "thread-4",
        name: "Old discussion 4",
        detail: "thread-4",
      },
      ...fileResults,
    ]);
  });

  it("matches workspace threads by project and disambiguates duplicate titles", () => {
    const results = buildMentionResults(
      [],
      "project beta",
      [],
      [],
      [
        {
          threadId: "thread-duplicate-a",
          title: "Investigate failure",
          updatedAt: "2026-08-29T00:00:00.000Z",
          projectName: "Project Beta",
        },
        {
          threadId: "thread-duplicate-b",
          title: "Investigate failure",
          updatedAt: "2026-08-28T00:00:00.000Z",
          projectName: "Project Beta",
        },
      ],
    );

    expect(results.map((entry) => ("detail" in entry ? entry.detail : undefined))).toEqual([
      "Project Beta · licate-a",
      "Project Beta · licate-b",
    ]);
  });

  it("shows at most three recent threads for an empty query", () => {
    const threads: ThreadMentionItem[] = Array.from({ length: 4 }, (_, index) => ({
      threadId: `thread-${index}`,
      title: `Thread ${index}`,
      updatedAt: `2026-08-${String(29 - index).padStart(2, "0")}T00:00:00.000Z`,
    }));
    Object.defineProperty(threads, 3, {
      get() {
        throw new Error("Empty queries should stop after three results");
      },
    });
    expect(buildMentionResults([], "", [], [], threads).map((entry) => entry.path)).toEqual([
      "thread-0",
      "thread-1",
      "thread-2",
    ]);
  });

  it("matches threads by worktree name and displays full worktree name in detail", () => {
    const results = buildMentionResults(
      [],
      "gpu-support",
      [],
      [],
      [
        {
          threadId: "thread-gpu",
          title: "Add full GPU support for macOS and Linux",
          updatedAt: "2026-08-29T00:00:00.000Z",
          worktreeName: "poracode-feature-gpu-support-b127b363",
        },
        {
          threadId: "thread-gpu-ws",
          title: "Add full GPU support for macOS and Linux",
          updatedAt: "2026-08-29T00:00:00.000Z",
          projectName: "Lightcode",
          worktreeName: "poracode-feature-gpu-support-b127b363",
        },
      ],
    );

    expect(results).toEqual([
      {
        type: "thread",
        path: "thread-gpu",
        name: "Add full GPU support for macOS and Linux",
        detail: "poracode-feature-gpu-support-b127b363",
      },
      {
        type: "thread",
        path: "thread-gpu-ws",
        name: "Add full GPU support for macOS and Linux",
        detail: "Lightcode · poracode-feature-gpu-support-b127b363",
      },
    ]);
  });

  it("does not match short hex queries against thread ids over title matches", () => {
    const results = buildMentionResults(
      [],
      "ed",
      [],
      [],
      [
        {
          threadId: "b1ededed-2222-4333-8444-555555555555",
          title: "Worktree sync task",
          updatedAt: "2026-08-29T10:00:00.000Z",
        },
        {
          threadId: "aaaaaaaa-1111-4222-8333-666666666666",
          title: "Editor polish",
          updatedAt: "2026-08-29T09:00:00.000Z",
        },
      ],
    );

    expect(results).toEqual([
      {
        type: "thread",
        path: "aaaaaaaa-1111-4222-8333-666666666666",
        name: "Editor polish",
        detail: "66666666",
      },
    ]);
  });

  it("matches thread ids once the query is long enough", () => {
    const results = buildMentionResults(
      [],
      "66666666",
      [],
      [],
      [
        {
          threadId: "aaaaaaaa-1111-4222-8333-666666666666",
          title: "Something else",
          updatedAt: "2026-08-29T10:00:00.000Z",
        },
      ],
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.path).toBe("aaaaaaaa-1111-4222-8333-666666666666");
  });

  it("ranks exact word matches in thread titles ahead of prefix and mid-word matches and formats remote environment details", () => {
    const results = buildMentionResults(
      [],
      "pr",
      [],
      [],
      [
        {
          threadId: "local-improve-d7181f02",
          title: "Improve stuck Apocalypse Warlock build now",
          updatedAt: "2026-08-26T00:00:00.000Z",
        },
        {
          threadId: "local-pr-43",
          title: "PR #43: Improve GPUI capture and UI parity",
          updatedAt: "2026-08-29T12:04:00.000Z",
          projectName: "Pora.take",
          worktreeName: "poracode/nimble-badger-314d2ec2",
        },
        {
          threadId: "local-pr-1296",
          title: "PR #1296 and PR #1312: Deep review",
          updatedAt: "2026-08-29T12:03:00.000Z",
          projectName: "Pora.code",
          worktreeName: "poracode/warm-albatross-d9556f77",
        },
        {
          threadId: "local-profile-1",
          title: "Profile Nightly app RAM usage and potential gains",
          updatedAt: "2026-08-29T12:02:00.000Z",
          projectName: "Pora.code",
          worktreeName: "poracode/eager-ibis-0c03d6c3",
        },
        {
          threadId: "local-profile-2",
          title: "Profile Nightly app RAM usage and improvements",
          updatedAt: "2026-08-29T12:01:00.000Z",
          projectName: "Pora.code",
          worktreeName: "poracode/cosmic-dolphin-976a96a1",
        },
        {
          threadId: "remote:env-mac:thread:5001abcd",
          title: "PR #5001: Prepare macOS Lume certification",
          updatedAt: "2026-08-29T11:56:00.000Z",
          projectName: "Home",
          environmentName: "MacBook",
        },
      ],
    );

    expect(results.map((entry) => entry.path)).toEqual([
      "local-pr-43",
      "local-pr-1296",
      "remote:env-mac:thread:5001abcd",
      "local-profile-1",
      "local-profile-2",
    ]);
    expect(results[2]).toEqual({
      type: "thread",
      path: "remote:env-mac:thread:5001abcd",
      name: "PR #5001: Prepare macOS Lume certification",
      detail: "Home · MacBook · 5001abcd",
    });

    const byEnvironment = buildMentionResults(
      [],
      "macbook",
      [],
      [],
      [
        {
          threadId: "local-1",
          title: "Local thread",
          updatedAt: "2026-08-29T12:00:00.000Z",
        },
        {
          threadId: "remote:env-mac:thread:5001abcd",
          title: "PR #5001: Prepare macOS Lume certification",
          updatedAt: "2026-08-29T11:56:00.000Z",
          environmentName: "MacBook",
        },
      ],
    );
    expect(byEnvironment).toEqual([
      {
        type: "thread",
        path: "remote:env-mac:thread:5001abcd",
        name: "PR #5001: Prepare macOS Lume certification",
        detail: "MacBook · 5001abcd",
      },
    ]);
  });

  it("lists crew roles only when the crew is active and filters them by query", () => {
    const crew = [
      { label: "Builder", detail: "Opus 5.5" },
      { label: "Scout", detail: "Gemini 3" },
    ];
    expect(
      buildMentionResults(fileResults, "", [], [], [], crew).map((entry) => entry.type),
    ).toEqual(["crew", "crew", "file"]);
    expect(buildMentionResults(fileResults, "", [], [], [], [])).toEqual(fileResults);
    expect(buildMentionResults(fileResults, "sco", [], [], [], crew)).toEqual([
      { type: "crew", path: "Scout", name: "Scout", detail: "Gemini 3" },
      ...fileResults,
    ]);
  });

  it("inserts a crew role mention as plain text", () => {
    const ref = createRef<MentionInputHandle>();
    render(
      createElement(MentionInput, {
        ...{
          placeholder: "Send a message...",
          projectLocation: undefined,
          onTextChange: vi.fn<(hasText: boolean) => void>(),
          onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        },
        ref,
        crewMentions: [{ label: "Builder", detail: "Opus 5.5" }],
      }),
    );

    const editor = typeMention("build");
    fireEvent.keyDown(editor, { key: "Enter" });

    expect(editor.textContent).toBe("@Builder ");
    expect(editor.querySelector("[data-thread-mention-id]")).toBeNull();
    expect(ref.current?.serializeSegments()).toEqual([{ kind: "text", content: "@Builder " }]);
  });

  it.each([false, true])(
    "preserves keyboard selection unless thread details change (changed=%s)",
    (changed) => {
      const ref = createRef<MentionInputHandle>();
      const threads = ["first", "second"].map((threadId) => ({
        threadId,
        title: threadId,
        updatedAt: "2026-08-29T00:00:00.000Z",
      }));
      const props = {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
      };
      const view = render(createElement(MentionInput, { ...props, threadMentions: threads }));
      const editor = typeMention("");
      fireEvent.keyDown(editor, { key: "ArrowDown" });
      view.rerender(
        createElement(MentionInput, {
          ...props,
          threadMentions: threads.map((item) => ({
            ...item,
            title: changed ? item.title.toUpperCase() : item.title,
          })),
        }),
      );
      fireEvent.keyDown(editor, { key: "Enter" });
      expect(ref.current?.serializeSegments()[0]).toMatchObject({
        kind: "thread",
        threadId: changed ? "first" : "second",
        title: changed ? "FIRST" : "second",
      });
    },
  );

  it("inserts a thread mention chip that round-trips its title and id", () => {
    const ref = createRef<MentionInputHandle>();
    render(
      createElement(MentionInput, {
        ...{
          placeholder: "Send a message...",
          projectLocation: undefined,
          onTextChange: vi.fn<(hasText: boolean) => void>(),
          onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        },
        ref,
        threadMentions: [
          {
            threadId: "thread-1",
            title: "Fix the composer",
            updatedAt: "2026-08-29T00:00:00.000Z",
          },
        ],
      }),
    );

    const editor = typeMention("composer");
    fireEvent.keyDown(editor, { key: "Enter" });

    const chip = editor.querySelector("[data-thread-mention-id]");
    expect(chip).not.toBeNull();
    expect(chip).toHaveAttribute("data-thread-mention-id", "thread-1");
    expect(chip).toHaveAttribute("data-thread-mention-title", "Fix the composer");
    expect(chip).toHaveClass("poracode-thread-mention-chip");
    expect(chip).toHaveAttribute("title", "Fix the composer");
    expect(ref.current?.serializeSegments()).toEqual([
      { kind: "thread", threadId: "thread-1", title: "Fix the composer" },
      { kind: "text", content: " " },
    ]);
  });
});

describe("MCP mention selection", () => {
  it.each(["ctrlKey", "metaKey"] as const)(
    "gives %s+Enter to the caller before selecting a mention",
    (modifier) => {
      const onInterceptKey = vi.fn<() => boolean>(() => true);
      const ref = createRef<MentionInputHandle>();
      render(
        createElement(MentionInput, {
          ...baseProps,
          ref,
          onInterceptKey,
          mcpMentions: [
            { id: "browser", name: "Browser", icon: Globe, detail: "MCP server", enabled: true },
          ],
        }),
      );
      const editor = typeMention("bro");
      fireEvent.keyDown(editor, { key: "Enter", [modifier]: true });
      expect(onInterceptKey).toHaveBeenCalledOnce();
      expect(ref.current?.serializeSegments()).toEqual([{ kind: "text", content: "@bro" }]);
    },
  );

  it.each([
    { isComposing: true, keyCode: 13 },
    { isComposing: false, keyCode: 229 },
  ])(
    "leaves IME Enter to the input method before mention selection (isComposing=$isComposing, keyCode=$keyCode)",
    (compositionFlags) => {
      const onSubmit = vi.fn<(segments: PromptSegment[]) => void>();
      const onInterceptKey = vi.fn<() => boolean>(() => false);
      render(
        createElement(MentionInput, {
          ...baseProps,
          onSubmit,
          onInterceptKey,
          mcpMentions: [
            { id: "browser", name: "Browser", icon: Globe, detail: "MCP server", enabled: true },
          ],
        }),
      );
      const editor = typeMention("bro");
      for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }]) {
        const confirmation = keyDownAt(
          editor,
          {
            key: "Enter",
            ...compositionFlags,
            ...modifiers,
          },
          100,
        );
        fireEvent(editor, confirmation);
        const replay = keyDownAt(editor, { key: "Enter", keyCode: 13, ...modifiers }, 100);
        fireEvent(editor, replay);
        expect(confirmation.defaultPrevented).toBe(false);
        expect(editor.textContent).toBe("@bro");
        expect(editor.querySelector("[data-mcp-id]")).toBeNull();
        expect(onSubmit).not.toHaveBeenCalled();
        expect(onInterceptKey).not.toHaveBeenCalled();
      }

      const selection = keyDownAt(editor, { key: "Enter" }, 101);
      fireEvent(editor, selection);
      expect(editor.querySelector("[data-mcp-id]")).toHaveAttribute("data-mcp-id", "browser");
      expect(onSubmit).not.toHaveBeenCalled();
      expect(onInterceptKey).not.toHaveBeenCalled();

      const submit = keyDownAt(editor, { key: "Enter" }, 102);
      fireEvent(editor, submit);
      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onInterceptKey).toHaveBeenCalledOnce();
    },
  );

  const baseProps = {
    placeholder: "Send a message...",
    projectLocation: undefined,
    onTextChange: vi.fn<(hasText: boolean) => void>(),
    onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
  };

  it("inserts an enabled MCP mention as a badge that flattens to the agent directive", () => {
    const onMcpMentionSelect = vi.fn<(id: string) => void>();
    const ref = createRef<MentionInputHandle>();
    render(
      createElement(MentionInput, {
        ...baseProps,
        ref,
        mcpMentions: [
          {
            id: "browser",
            name: "Browser",
            icon: Globe,
            detail: "MCP server",
            enabled: true,
          },
        ],
        onMcpMentionSelect,
      }),
    );

    const editor = typeMention("bro");
    fireEvent.keyDown(editor, { key: "Enter" });

    const chip = editor.querySelector("[data-mcp-name]");
    expect(chip).not.toBeNull();
    expect(chip).toHaveAttribute("data-mcp-id", "browser");
    expect(chip).toHaveAttribute("data-mcp-name", "Browser");
    // The badge still flattens to the `@Browser` directive the agent reads.
    expect(ref.current?.serialize()).toBe("@Browser");
    expect(onMcpMentionSelect).not.toHaveBeenCalled();
  });

  it("enables a disabled MCP without adding prompt text", () => {
    const onMcpMentionSelect = vi.fn<(id: string) => void>();
    render(
      createElement(MentionInput, {
        ...baseProps,
        mcpMentions: [
          {
            id: "browser",
            name: "Browser",
            icon: Globe,
            detail: "MCP server",
            enabled: false,
          },
        ],
        onMcpMentionSelect,
      }),
    );

    const editor = typeMention("bro");
    fireEvent.keyDown(editor, { key: "Enter" });

    expect(editor).toBeEmptyDOMElement();
    expect(onMcpMentionSelect).toHaveBeenCalledWith("browser");
  });
});

describe("plugin mention selection", () => {
  it("keeps a plugin's icon through undo and redo without relabeling its finalize skill", async () => {
    const ref = createRef<MentionInputHandle>();
    const { unmount } = render(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
      }),
    );
    const skill: PromptSegment = {
      kind: "skill",
      name: "finalize",
      invocation: "/finalize",
      provider: "Poracode",
      scope: "global",
      pluginId: "app-controls",
    };
    act(() => ref.current?.restoreFromSegments([skill]));
    const editor = screen.getByRole("textbox");
    const finalize = editor.querySelector('[data-skill-name="finalize"]');
    expect(finalize).toHaveTextContent("finalize");
    expect(finalize).toHaveAttribute("aria-label", "Skill: finalize");
    expect(finalize?.querySelector("svg")).not.toBeNull();
    expect(finalize?.querySelector("img")).toBeNull();

    const segments: PromptSegment[] = [
      { ...skill, name: "poracode", invocation: "/poracode", pluginName: "Poracode" },
    ];
    act(() => ref.current?.restoreFromSegments(segments, { undoable: true }));
    await waitFor(() => expect(editor.querySelector("[data-plugin-icon] img")).not.toBeNull());
    expect(editor.querySelector("[data-plugin-icon] svg")).toBeNull();
    expect(editor.querySelector('[data-plugin-name="Poracode"]')).toHaveTextContent("Poracode");
    expect(ref.current?.serializeSegments()).toEqual(segments);

    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    await waitFor(() => expect(editor.querySelector("[data-plugin-icon]")).toBeNull());
    expect(ref.current?.serializeSegments()).toEqual([skill]);
    fireEvent.keyDown(editor, { key: "z", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(editor.querySelectorAll("[data-plugin-icon] img")).toHaveLength(1));
    expect(ref.current?.serializeSegments()).toEqual(segments);

    act(() => ref.current?.clear());
    await waitFor(() => expect(editor).toBeEmptyDOMElement());
    unmount();
  });

  it("inserts one plugin badge that preserves the core skill and plugin identity", () => {
    const ref = createRef<MentionInputHandle>();
    render(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        pluginMentions: [
          {
            id: "github",
            name: "GitHub",
            detail: "Plugin",
            command: {
              id: "github",
              label: "GitHub",
              skillName: "github",
              skillPath: "C:\\plugins\\github\\skills\\github\\SKILL.md",
              skillInvocation: "$github",
              skillProvider: "GitHub",
              skillScope: "global",
              pluginId: "github",
              pluginName: "GitHub",
            },
          },
        ],
      }),
    );

    const editor = typeMention("git");
    fireEvent.keyDown(editor, { key: "Enter" });

    expect(editor.querySelector('[data-plugin-id="github"]')).toHaveTextContent("GitHub");
    expect(editor.querySelector('[data-plugin-id="github"]')).toHaveAttribute(
      "aria-label",
      "GitHub",
    );
    expect(ref.current?.serializeSegments()).toEqual([
      {
        kind: "skill",
        name: "github",
        path: "C:\\plugins\\github\\skills\\github\\SKILL.md",
        invocation: "$github",
        provider: "GitHub",
        scope: "global",
        pluginId: "github",
        pluginName: "GitHub",
      },
      { kind: "text", content: " " },
    ]);
  });

  it("turns on the built-in servers whose mention rows the plugin replaces", () => {
    const onMcpMentionSelect = vi.fn<(id: string) => void>();
    render(
      createElement(MentionInput, {
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        onMcpMentionSelect,
        pluginMentions: [
          {
            id: "browser-tools",
            name: "Browser",
            enablesMcpServerIds: ["browser"],
            command: {
              id: "browser-control",
              label: "Browser Control",
              skillName: "browser-control",
              skillPath: String.raw`C:\plugins\browser-tools\skills\browser-control\SKILL.md`,
              skillInvocation: "$browser-control",
              skillProvider: "Browser",
              skillScope: "global",
              pluginId: "browser-tools",
              pluginName: "Browser",
            },
          },
        ],
      }),
    );

    const editor = typeMention("bro");
    fireEvent.keyDown(editor, { key: "Enter" });

    expect(editor.querySelector('[data-plugin-id="browser-tools"]')).not.toBeNull();
    expect(onMcpMentionSelect).toHaveBeenCalledWith("browser");
  });
});

describe("Enter handling", () => {
  const baseProps = {
    placeholder: "Send a message...",
    projectLocation: undefined,
    onTextChange: vi.fn<(hasText: boolean) => void>(),
  };

  it("does not submit a non-composing replay of the same native IME Enter", () => {
    const onSubmit = vi.fn<(segments: PromptSegment[]) => void>();
    const onInterceptKey = vi.fn<() => boolean>(() => false);
    render(createElement(MentionInput, { ...baseProps, onSubmit, onInterceptKey }));
    const editor = screen.getByRole("textbox");
    editor.appendChild(document.createTextNode("한"));
    const confirming = keyDownAt(
      editor,
      {
        key: "Enter",
        isComposing: true,
        keyCode: 229,
      },
      100,
    );
    fireEvent(editor, confirming);
    fireEvent.compositionEnd(editor, { data: "한" });
    fireEvent.keyUp(editor, { key: "Enter" });
    // Recorded macOS Korean sequence: the IME replays the same physical Enter
    // after composition ends, with the original native event timestamp.
    const replay = keyDownAt(editor, { key: "Enter", isComposing: false, keyCode: 13 }, 100);
    fireEvent(editor, replay);
    expect(replay.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onInterceptKey).not.toHaveBeenCalled();
    expect(editor).toHaveTextContent("한");

    const nextPress = keyDownAt(editor, { key: "Enter", keyCode: 13 }, 101);
    fireEvent(editor, nextPress);
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith([{ kind: "text", content: "한" }]);
  });

  it("submits an empty editor on Enter only while dictation will fill it", () => {
    const onSubmit = vi.fn<(segments: PromptSegment[]) => void>();
    let dictating = false;
    const voiceInputRef = {
      current: { toggle: () => true, isDictating: () => dictating },
    };
    render(createElement(MentionInput, { ...baseProps, onSubmit, voiceInputRef }));
    const editor = screen.getByRole("textbox");
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    dictating = true;
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith([]);
  });

  it("does not deduplicate unrelated zero-timestamp synthetic Enter presses", () => {
    const onSubmit = vi.fn<(segments: PromptSegment[]) => void>();
    render(createElement(MentionInput, { ...baseProps, onSubmit }));
    const editor = screen.getByRole("textbox");
    editor.appendChild(document.createTextNode("hello"));
    fireEvent(editor, keyDownAt(editor, { key: "Enter", isComposing: true }, 0));
    fireEvent(editor, keyDownAt(editor, { key: "Enter" }, 0));
    expect(onSubmit).toHaveBeenCalledOnce();
    fireEvent(editor, keyDownAt(editor, { key: "Enter", ctrlKey: true }, 0));
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it("retires IME replay identity on another key and does not share it across inputs", () => {
    const onSubmit = vi.fn<(segments: PromptSegment[]) => void>();
    const { unmount } = render(createElement(MentionInput, { ...baseProps, onSubmit }));
    let editor = screen.getByRole("textbox");
    editor.appendChild(document.createTextNode("hello"));
    fireEvent(editor, keyDownAt(editor, { key: "Enter", isComposing: true }, 100));
    fireEvent.keyDown(editor, { key: "ArrowLeft" });
    fireEvent(editor, keyDownAt(editor, { key: "Enter" }, 100));
    expect(onSubmit).toHaveBeenCalledOnce();
    fireEvent(editor, keyDownAt(editor, { key: "Enter", isComposing: true }, 200));
    unmount();
    render(createElement(MentionInput, { ...baseProps, onSubmit }));
    editor = screen.getByRole("textbox");
    editor.appendChild(document.createTextNode("next field"));
    fireEvent(editor, keyDownAt(editor, { key: "Enter", metaKey: true }, 200));
    expect(onSubmit).toHaveBeenLastCalledWith([{ kind: "text", content: "next field" }]);
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it("submits with Enter by default", () => {
    const onSubmit = vi.fn<(segments: PromptSegment[]) => void>();
    render(
      createElement(MentionInput, {
        ...baseProps,
        onSubmit,
      }),
    );

    const editor = screen.getByRole("textbox");
    editor.appendChild(document.createTextNode("hello"));
    fireEvent.keyDown(editor, { key: "Enter" });

    expect(onSubmit).toHaveBeenCalledWith([{ kind: "text", content: "hello" }]);
  });

  it.each([
    { isComposing: true, keyCode: 13 },
    { isComposing: false, keyCode: 229 },
  ])(
    "preserves an IME candidate until the next ordinary Enter (isComposing=$isComposing, keyCode=$keyCode)",
    (compositionFlags) => {
      const onSubmit = vi.fn<(segments: PromptSegment[]) => void>();
      const onInterceptKey = vi.fn<() => boolean>(() => false);
      render(createElement(MentionInput, { ...baseProps, onSubmit, onInterceptKey }));
      const editor = screen.getByRole("textbox");
      fireEvent.compositionStart(editor);
      editor.appendChild(document.createTextNode("日本語"));
      fireEvent.input(editor);
      // Some input methods end composition before the confirming keydown.
      if (!compositionFlags.isComposing) {
        fireEvent.compositionEnd(editor, { data: "日本語" });
      }
      const confirmation = keyDownAt(editor, { key: "Enter", ...compositionFlags }, 100);
      fireEvent(editor, confirmation);

      expect(confirmation.defaultPrevented).toBe(false);
      expect(editor).toHaveTextContent("日本語");
      expect(onSubmit).not.toHaveBeenCalled();
      expect(onInterceptKey).not.toHaveBeenCalled();

      if (compositionFlags.isComposing) {
        fireEvent.compositionEnd(editor, { data: "日本語" });
      }
      const nextPress = keyDownAt(editor, { key: "Enter", keyCode: 13 }, 101);
      fireEvent(editor, nextPress);
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith([{ kind: "text", content: "日本語" }]);
      expect(onInterceptKey).toHaveBeenCalledOnce();
    },
  );

  it("leaves Enter available for newline insertion when submitOnEnter is false", () => {
    const onSubmit = vi.fn<(segments: PromptSegment[]) => void>();
    render(
      createElement(MentionInput, {
        ...baseProps,
        onSubmit,
        submitOnEnter: false,
      }),
    );

    const editor = screen.getByRole("textbox");
    editor.appendChild(document.createTextNode("hello"));
    const event = createEvent.keyDown(editor, { key: "Enter" });
    fireEvent(editor, event);

    expect(event.defaultPrevented).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("structured segment insertion", () => {
  it("restores, submits, removes and undoes a selection without losing its full text", async () => {
    const ref = createRef<MentionInputHandle>();
    const onSubmit = vi.fn<(segments: PromptSegment[]) => void>();
    const segments: PromptSegment[] = [
      { kind: "text", content: "Question: " },
      { kind: "text", content: "first line\nsecond @file.ts line", selection: true },
      { kind: "text", content: " please" },
    ];
    renderWithI18n(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit,
      }),
    );
    act(() => ref.current?.restoreFromSegments(segments));
    const editor = screen.getByRole("textbox");
    await waitFor(() =>
      expect(editor.querySelector("[data-selection-preview]")?.textContent).toBe(
        "first line second @file.ts line",
      ),
    );
    expect(ref.current?.serializeSegments()).toEqual(segments);
    expect(ref.current?.serialize()).toBe("Question: first line\nsecond @file.ts line please");
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith(segments);
    fireEvent.mouseDown(screen.getByRole("button", { name: "Remove" }));
    expect(editor.querySelector("[data-selection-text]")).toBeNull();
    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    expect(ref.current?.serializeSegments()).toEqual(segments);
  });

  it.each(["(hover: none), (pointer: coarse)", "(max-width: 767px)"])(
    "opens the full selection without submitting or changing the draft when %s",
    async (activeQuery) => {
      const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
        matches: query === activeQuery,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }));
      const ref = createRef<MentionInputHandle>();
      const onSubmit = vi.fn<(segments: PromptSegment[]) => void>();
      const segments: PromptSegment[] = [
        { kind: "text", content: "First line\nSecond line", selection: true },
      ];
      const view = renderWithI18n(
        createElement(MentionInput, {
          ref,
          placeholder: "Send a message...",
          projectLocation: undefined,
          onTextChange: vi.fn<(hasText: boolean) => void>(),
          onSubmit,
        }),
      );
      try {
        act(() => ref.current?.restoreFromSegments(segments));
        const trigger = await screen.findByRole("button", { name: "First line Second line" });
        fireEvent.pointerDown(trigger, { pointerType: "touch", pointerId: 1, button: 0 });
        fireEvent.pointerUp(trigger, { pointerType: "touch", pointerId: 1, button: 0 });
        fireEvent.click(trigger);
        const preview = await screen.findByRole("dialog", { name: "Preview" });
        expect(preview.textContent).toBe("First line\nSecond line");
        expect(ref.current?.serializeSegments()).toEqual(segments);
        expect(onSubmit).not.toHaveBeenCalled();
        fireEvent.keyDown(preview, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Preview" })).toBeNull());
        trigger.focus();
        fireEvent.keyDown(trigger, { key: "Enter", code: "Enter" });
        fireEvent.keyUp(trigger, { key: "Enter", code: "Enter" });
        expect(onSubmit).not.toHaveBeenCalled();
        expect(await screen.findByRole("dialog", { name: "Preview" })).toHaveTextContent(
          "First line Second line",
        );
      } finally {
        view.unmount();
        matchMedia.mockRestore();
        resetAdaptiveLayoutForTest();
      }
    },
  );

  it("renders and restores multiple diff-comment badges", () => {
    const ref = createRef<MentionInputHandle>();
    const comments: PromptSegment[] = [
      {
        kind: "diff_comment",
        path: "src/a.ts",
        lineNumber: 12,
        side: "new",
        staged: false,
        body: "Keep this guard.",
      },
      { kind: "text", content: "\n\n" },
      {
        kind: "diff_comment",
        path: "src/b.ts",
        lineNumber: 7,
        side: "old",
        staged: true,
        body: "Why was this removed?",
      },
    ];
    render(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
      }),
    );

    act(() => ref.current?.restoreFromSegments(comments));

    expect(screen.getByRole("textbox").querySelectorAll("[data-diff-comment-path]")).toHaveLength(
      2,
    );
    expect(ref.current?.serializeSegments()).toEqual(comments);
  });

  it("deletes a diff-comment badge with Backspace", () => {
    const ref = createRef<MentionInputHandle>();
    render(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
      }),
    );

    act(() => {
      ref.current?.restoreFromSegments([
        {
          kind: "diff_comment",
          path: "src/a.ts",
          lineNumber: 3,
          side: "new",
          staged: false,
          body: "Need a check",
        },
      ]);
    });

    const editor = screen.getByRole("textbox");
    const chip = editor.querySelector("[data-diff-comment-path]");
    expect(chip).not.toBeNull();
    const selection = window.getSelection();
    expect(selection).not.toBeNull();
    const range = document.createRange();
    const safeSelection = selection!;
    const safeChip = chip!;
    range.setStartAfter(safeChip);
    range.collapse(true);
    safeSelection.removeAllRanges();
    safeSelection.addRange(range);

    fireEvent.keyDown(editor, { key: "Backspace" });

    expect(editor.querySelector("[data-diff-comment-path]")).toBeNull();
    expect(ref.current?.serializeSegments()).toEqual([]);
  });

  it.each(["", "Please ", "Please\n", "Please\n\n"])(
    "preserves surrounding text and line breaks when selecting a dollar skill after %j",
    (prefix) => {
      const ref = createRef<MentionInputHandle>();
      const onSlashCommandChange = vi.fn<(query: string | null) => void>();
      render(
        createElement(MentionInput, {
          ref,
          placeholder: "Send a message...",
          projectLocation: undefined,
          onTextChange: vi.fn<(hasText: boolean) => void>(),
          onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
          onSlashCommandChange,
        }),
      );
      act(() => {
        ref.current?.restoreFromSegments([{ kind: "text", content: `${prefix}$rev suffix` }]);
      });
      const editor = screen.getByRole("textbox");
      const text = editor.lastChild!;
      const range = document.createRange();
      range.setStart(text, (text.textContent ?? "").indexOf("$rev") + 4);
      range.collapse(true);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      fireEvent.input(editor);
      expect(onSlashCommandChange).toHaveBeenLastCalledWith("$rev");

      act(() => {
        ref.current?.insertSlashCommand({
          id: "review-code",
          label: "review-code",
          section: "skills",
          skillName: "review-code",
          skillPath: "/skills/review-code/SKILL.md",
          skillInvocation: "$review-code",
          skillProvider: "Shared",
          skillScope: "global",
        });
      });
      const segments: PromptSegment[] = [
        ...(prefix ? [{ kind: "text" as const, content: prefix }] : []),
        {
          kind: "skill",
          name: "review-code",
          path: "/skills/review-code/SKILL.md",
          invocation: "$review-code",
          provider: "Shared",
          scope: "global",
        },
        { kind: "text", content: "  suffix" },
      ];
      expect(ref.current?.serializeSegments()).toEqual(segments);
      expect(onSlashCommandChange).toHaveBeenLastCalledWith(null);
      fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
      expect(ref.current?.serialize()).toBe(`${prefix}$rev suffix`);
      fireEvent.keyDown(editor, { key: "z", ctrlKey: true, shiftKey: true });
      expect(ref.current?.serializeSegments()).toEqual(segments);
    },
  );

  it("inserts a seeded skill directly without requiring a caret trigger", () => {
    const ref = createRef<MentionInputHandle>();
    render(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
      }),
    );

    act(() => {
      ref.current?.insertSegments([
        {
          kind: "skill",
          name: "skill-creator",
          path: "/bundled/skill-creator/SKILL.md",
          invocation: "Use the skill-creator skill.",
          provider: "Codex",
          scope: "global",
        },
        { kind: "text", content: " Create a managed skill." },
      ]);
    });

    expect(
      screen.getByRole("textbox").querySelector('[data-slash-command="skill-creator"]'),
    ).not.toBeNull();
    expect(ref.current?.serializeSegments()).toEqual([
      {
        kind: "skill",
        name: "skill-creator",
        path: "/bundled/skill-creator/SKILL.md",
        invocation: "Use the skill-creator skill.",
        provider: "Codex",
        scope: "global",
      },
      { kind: "text", content: " Create a managed skill." },
    ]);
  });

  it("can append segments without stealing focus", () => {
    const ref = createRef<MentionInputHandle>();
    render(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
      }),
    );
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();

    act(() => {
      ref.current?.insertSegments([{ kind: "text", content: "review note" }], {
        atEnd: true,
        focus: false,
      });
    });

    expect(ref.current?.serialize()).toBe("review note");
    expect(outside).toHaveFocus();
    outside.remove();
  });
});

function pasteText(editor: HTMLElement, text: string) {
  fireEvent.paste(editor, {
    clipboardData: {
      files: [],
      items: [],
      getData: (type: string) => (type === "text/plain" ? text : ""),
    },
  });
}

function setCaretAtEnd(editor: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(editor);
  range.collapse(false);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

describe("paste token conversion", () => {
  const slashCommands = [
    { id: "goal", label: "goal", description: "Set a goal" },
    {
      id: "review-code",
      label: "review-code",
      section: "skills" as const,
      skillName: "review-code",
      skillPath: "/skills/review-code/SKILL.md",
      skillInvocation: "$review-code",
      skillProvider: "Shared",
      skillScope: "global" as const,
    },
  ];
  const mcpMentions: McpMentionItem[] = [
    { id: "browser", name: "Browser", icon: Globe, detail: "MCP server", enabled: true },
    { id: "computer-use", name: "Computer Use", icon: Monitor, detail: "MCP", enabled: false },
  ];
  const pluginMentions: PluginMentionItem[] = [
    {
      id: "github",
      name: "GitHub",
      detail: "Plugin",
      enablesMcpServerIds: ["github-mcp"],
      command: {
        id: "github",
        label: "GitHub",
        section: "skills",
        skillName: "github",
        skillPath: "/plugins/github/skills/github/SKILL.md",
        skillInvocation: "$github",
        skillProvider: "GitHub",
        skillScope: "global",
        pluginId: "github",
        pluginName: "GitHub",
      },
    },
  ];
  const threadMentions: ThreadMentionItem[] = [
    { threadId: "thread-1", title: "Fix login", updatedAt: "2026-11-21T00:00:00Z" },
  ];

  it("converts pasted /goal, $skill, and @mentions into badges and supports undo/redo", () => {
    const ref = createRef<MentionInputHandle>();
    const onMcpMentionSelect = vi.fn<(id: string) => void>();
    render(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        slashCommands,
        mcpMentions,
        pluginMentions,
        threadMentions,
        onMcpMentionSelect,
      }),
    );

    const editor = screen.getByRole("textbox");
    setCaretAtEnd(editor);
    pasteText(
      editor,
      "/goal run $review-code on @src/app.ts with @Browser, @Computer Use, @GitHub, and @Fix login",
    );

    expect(editor.querySelector('[data-slash-command="goal"]')).not.toBeNull();
    expect(editor.querySelector('[data-skill-name="review-code"]')).not.toBeNull();
    expect(editor.querySelector('[data-mention-path="src/app.ts"]')).not.toBeNull();
    expect(editor.querySelector('[data-mcp-id="browser"]')).not.toBeNull();
    expect(editor.querySelector('[data-mcp-id="computer-use"]')).not.toBeNull();
    expect(editor.querySelector('[data-plugin-id="github"]')).not.toBeNull();
    expect(editor.querySelector('[data-thread-mention-id="thread-1"]')).not.toBeNull();
    expect(onMcpMentionSelect).toHaveBeenCalledWith("computer-use");
    expect(onMcpMentionSelect).toHaveBeenCalledWith("github-mcp");

    expect(ref.current?.serializeSegments()).toEqual([
      { kind: "text", content: "/goal run " },
      {
        kind: "skill",
        name: "review-code",
        path: "/skills/review-code/SKILL.md",
        invocation: "$review-code",
        provider: "Shared",
        scope: "global",
      },
      { kind: "text", content: " on " },
      { kind: "file", path: "src/app.ts" },
      { kind: "text", content: " with " },
      { kind: "mcp", id: "browser", name: "Browser" },
      { kind: "text", content: ", " },
      { kind: "mcp", id: "computer-use", name: "Computer Use" },
      { kind: "text", content: ", " },
      {
        kind: "skill",
        name: "github",
        path: "/plugins/github/skills/github/SKILL.md",
        invocation: "$github",
        provider: "GitHub",
        scope: "global",
        pluginId: "github",
        pluginName: "GitHub",
      },
      { kind: "text", content: ", and " },
      { kind: "thread", threadId: "thread-1", title: "Fix login" },
      { kind: "text", content: " " },
    ]);

    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    expect(editor).toBeEmptyDOMElement();
    fireEvent.keyDown(editor, { key: "z", ctrlKey: true, shiftKey: true });
    expect(editor.querySelector('[data-slash-command="goal"]')).not.toBeNull();
    expect(editor.querySelector('[data-mention-path="src/app.ts"]')).not.toBeNull();
  });

  it("converts standalone pasted /goal and keeps mid-sentence /goal plain", () => {
    const ref = createRef<MentionInputHandle>();
    render(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        slashCommands,
      }),
    );

    const editor = screen.getByRole("textbox");
    setCaretAtEnd(editor);
    pasteText(editor, "/goal");
    expect(editor.querySelector('[data-slash-command="goal"]')).not.toBeNull();
    expect(ref.current?.serialize()).toBe("/goal");

    act(() => ref.current?.restoreFromSegments([{ kind: "text", content: "discuss " }]));
    setCaretAtEnd(editor);
    pasteText(editor, "/goal");
    expect(editor.querySelector('[data-slash-command="goal"]')).toBeNull();
    expect(ref.current?.serialize()).toBe("discuss /goal");
  });

  it("updates slash trigger state when pasting a partial command", () => {
    const onSlashCommandChange = vi.fn<(query: string | null) => void>();
    render(
      createElement(MentionInput, {
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        slashCommands,
        onSlashCommandChange,
      }),
    );

    const editor = screen.getByRole("textbox");
    setCaretAtEnd(editor);
    pasteText(editor, "/go");
    expect(editor.querySelector('[data-slash-command="goal"]')).toBeNull();
    expect(onSlashCommandChange).toHaveBeenLastCalledWith("go");
  });

  it("replaces a full selection with a pasted leading /goal badge", () => {
    const ref = createRef<MentionInputHandle>();
    render(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        slashCommands,
      }),
    );

    act(() => ref.current?.restoreFromSegments([{ kind: "text", content: "old draft" }]));
    const editor = screen.getByRole("textbox");
    const range = document.createRange();
    range.selectNodeContents(editor);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    pasteText(editor, "/goal new task");
    expect(editor.querySelector('[data-slash-command="goal"]')).not.toBeNull();
    expect(ref.current?.serialize()).toBe("/goal new task");
  });

  it("adds a trailing space when pasting a skill before text inside a contentEditable div block", () => {
    const ref = createRef<MentionInputHandle>();
    render(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        slashCommands,
      }),
    );

    const editor = screen.getByRole("textbox");
    const block = document.createElement("div");
    const textNode = document.createTextNode("please");
    block.appendChild(textNode);
    editor.appendChild(block);

    const range = document.createRange();
    range.setStart(textNode, 0);
    range.collapse(true);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    pasteText(editor, "$review-code");
    expect(editor.querySelector('[data-skill-name="review-code"]')).not.toBeNull();
    expect(ref.current?.serialize()).toBe("$review-code please");
  });

  it("pastes literal plain text on Ctrl+Shift+V and Option+Cmd+Shift+V, supports undo, and resets plain-paste state", () => {
    const ref = createRef<MentionInputHandle>();
    render(
      createElement(MentionInput, {
        ref,
        placeholder: "Send a message...",
        projectLocation: undefined,
        onTextChange: vi.fn<(hasText: boolean) => void>(),
        onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        slashCommands,
      }),
    );

    const editor = screen.getByRole("textbox");
    setCaretAtEnd(editor);

    fireEvent.keyDown(editor, { key: "V", ctrlKey: true, shiftKey: true });
    pasteText(editor, "/goal literal text");

    expect(editor.querySelector("[data-slash-command]")).toBeNull();
    expect(ref.current?.serialize()).toBe("/goal literal text");

    // Undo reverts the plain-text paste cleanly.
    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    expect(ref.current?.serialize()).toBe("");

    // macOS Paste and Match Style (Option+Cmd+Shift+V) also pastes literal plain text.
    setCaretAtEnd(editor);
    fireEvent.keyDown(editor, { key: "V", metaKey: true, shiftKey: true, altKey: true });
    pasteText(editor, "/goal mac literal");
    expect(editor.querySelector("[data-slash-command]")).toBeNull();
    expect(ref.current?.serialize()).toBe("/goal mac literal");

    // A non-firing Meta+Shift+V followed by Meta+V must NOT misclassify the normal paste as plain.
    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    setCaretAtEnd(editor);
    fireEvent.keyDown(editor, { key: "V", metaKey: true, shiftKey: true });
    fireEvent.keyDown(editor, { key: "Meta", metaKey: true });
    fireEvent.keyDown(editor, { key: "v", metaKey: true });
    pasteText(editor, "/goal converted");
    expect(editor.querySelector('[data-slash-command="goal"]')).not.toBeNull();
  });
});

describe("voice transcript focus behavior on compact mobile vs desktop", () => {
  it("inserts preview and commit transcripts without stealing focus or calling Selection.addRange when unfocused on compact layout", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        media: query,
        matches: query === "(max-width: 767px)",
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })),
    );
    initializeAdaptiveLayout();
    const ref = createRef<MentionInputHandle>();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    const addRangeSpy = vi.spyOn(Selection.prototype, "addRange");

    try {
      render(
        createElement(MentionInput, {
          ref,
          placeholder: "Send a message...",
          projectLocation: undefined,
          onTextChange: vi.fn<(hasText: boolean) => void>(),
          onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        }),
      );

      act(() => ref.current?.previewVoiceTranscript("hello"));
      expect(addRangeSpy).not.toHaveBeenCalled();
      expect(outside).toHaveFocus();

      act(() => ref.current?.commitVoiceTranscript("hello world"));
      expect(addRangeSpy).not.toHaveBeenCalled();
      expect(outside).toHaveFocus();
      expect(ref.current?.serialize()).toBe("hello world");
    } finally {
      addRangeSpy.mockRestore();
      outside.remove();
      resetAdaptiveLayoutForTest();
      vi.unstubAllGlobals();
    }
  });

  it("restores editor focus on desktop commitVoiceTranscript", () => {
    const ref = createRef<MentionInputHandle>();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();

    try {
      render(
        createElement(MentionInput, {
          ref,
          placeholder: "Send a message...",
          projectLocation: undefined,
          onTextChange: vi.fn<(hasText: boolean) => void>(),
          onSubmit: vi.fn<(segments: PromptSegment[]) => void>(),
        }),
      );
      const editor = screen.getByRole("textbox");

      act(() => ref.current?.commitVoiceTranscript("dictated on desktop"));
      expect(editor).toHaveFocus();
      expect(ref.current?.serialize()).toBe("dictated on desktop");
    } finally {
      outside.remove();
    }
  });
});
