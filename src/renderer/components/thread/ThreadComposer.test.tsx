import { act, fireEvent, screen } from "@testing-library/react";
import { createRef, useState } from "react";
import { runAfterTransition } from "react-aria/private/utils/runAfterTransition";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { ComposerAddMenu } from "../composer/ComposerAddMenu";
import { ComposerVoiceInput } from "../composer/ComposerVoiceInput";
import type { MentionInputHandle } from "../composer/MentionInput";
import type { VoiceInputHandle } from "../composer/VoiceInputButton";
import { isPlanModeControl, planWorkToggle } from "../providers/composerControlBuilders";
import {
  shouldMoveComposerControlToMobileOverflow,
  ThreadComposer,
  type ComposerControl,
} from "./ThreadComposer";
import type { ProviderModelMenuProvider } from "../common/ProviderModelMenu/ProviderModelMenu";

const { getDroppedFilePaths, isCompactClientSurfaceMock } = vi.hoisted(() => ({
  getDroppedFilePaths: vi.fn<(files: File[]) => string[]>(),
  isCompactClientSurfaceMock: vi.fn<() => boolean>(() => false),
}));

vi.mock("../composer/LazyVoiceInputButton", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    LazyVoiceInputButton: forwardRef<{ toggle: () => boolean }>(function FakeVoice(_props, ref) {
      useImperativeHandle(ref, () => ({ toggle: () => true }));
      return <button type="button" data-fake-voice="" aria-label="Start voice input" />;
    }),
  };
});

vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  isCompactClientSurface: isCompactClientSurfaceMock,
  readBridge: () => ({ getDroppedFilePaths }),
}));

const originalResizeObserver = globalThis.ResizeObserver;

class MockResizeObserver {
  static instances = new Set<MockResizeObserver>();

  readonly #callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.#callback = callback;
    MockResizeObserver.instances.add(this);
  }

  observe() {}
  unobserve() {}
  disconnect() {
    MockResizeObserver.instances.delete(this);
  }

  static notify(element: Element) {
    for (const instance of MockResizeObserver.instances) {
      instance.#callback([{ target: element } as ResizeObserverEntry], instance as ResizeObserver);
    }
  }

  static reset() {
    MockResizeObserver.instances.clear();
  }
}

function composerControls(): ComposerControl[] {
  return [
    {
      value: "auto",
      options: [{ id: "auto", label: "Auto" }],
      hideLabelOnWrap: true,
    },
    {
      kind: "toggle",
      label: "Plan",
      isSelected: true,
      hideLabelOnWrap: true,
      onChange: vi.fn<(selected: boolean) => void>(),
    },
  ];
}

function renderComposer(controls = composerControls()) {
  return render(
    <ThreadComposer
      controls={controls}
      placeholder="Send a message..."
      prompt=""
      submitDisabled
      submitLabel="Send message"
      onPromptChange={vi.fn<(value: string) => void>()}
      onSubmit={vi.fn<() => void>()}
    />,
  );
}

function renderComposerWithAttach(onAttachFiles: (paths: string[]) => void) {
  return render(
    <ThreadComposer
      controls={composerControls()}
      placeholder="Send a message..."
      prompt=""
      submitDisabled
      submitLabel="Send message"
      onAttachFiles={onAttachFiles}
      onPromptChange={vi.fn<(value: string) => void>()}
      onSubmit={vi.fn<() => void>()}
    />,
  );
}

function attachmentPanel(
  onAttachFiles: (paths: string[]) => void,
  attachmentDropScope: "composer" | "panel" = "panel",
) {
  return (
    <div data-poracode-attachment-drop-target="">
      <p>Transcript</p>
      <ThreadComposer
        attachmentDropScope={attachmentDropScope}
        controls={[]}
        placeholder="Send a message..."
        prompt=""
        submitDisabled
        submitLabel="Send message"
        onAttachFiles={onAttachFiles}
        onPromptChange={vi.fn<(value: string) => void>()}
        onSubmit={vi.fn<() => void>()}
      />
    </div>
  );
}

function visibleText(text: string): HTMLElement {
  const matches = screen.getAllByText(text);
  const visible = matches.find((element) => !element.closest('[aria-hidden="true"]'));
  expect(visible).toBeDefined();
  return visible!;
}

function setProbeMeasurements(
  container: HTMLElement,
  widths: readonly number[],
  clientWidth = 100,
) {
  const probes = [...container.querySelectorAll<HTMLElement>(".probe-wrap-container")];
  for (const [index, probe] of probes.entries()) {
    Object.defineProperties(probe, {
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => widths[index] ?? 100 },
    });
  }
}

function composerToolbar(container: HTMLElement): HTMLElement {
  const toolbar = container.querySelector<HTMLElement>(".poracode-composer-toolbar");
  expect(toolbar).not.toBeNull();
  return toolbar!;
}

function setToolbarWidth(container: HTMLElement, width: number) {
  Object.defineProperty(composerToolbar(container), "clientWidth", {
    configurable: true,
    get: () => width,
  });
}

describe("ThreadComposer", () => {
  beforeEach(() => {
    getDroppedFilePaths.mockReset();
    isCompactClientSurfaceMock.mockReturnValue(false);
    MockResizeObserver.reset();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it("mounts the voice button only in the visible toolbar so its shared ref is the live one", async () => {
    const voiceInputRef = createRef<VoiceInputHandle>();
    const mentionRef = createRef<MentionInputHandle>();
    const { container } = render(
      <ThreadComposer
        controls={[]}
        placeholder="Send a message..."
        prompt=""
        submitDisabled
        submitLabel="Send message"
        onPromptChange={() => {}}
        onSubmit={() => {}}
        afterControls={
          <ComposerVoiceInput
            show
            isDisabled={false}
            mentionRef={mentionRef}
            voiceInputRef={voiceInputRef}
          />
        }
      />,
    );
    const voice = await screen.findByRole("button", { name: "Start voice input" });
    expect(container.querySelectorAll("[data-fake-voice]")).toHaveLength(1);
    expect(voice.closest('[aria-hidden="true"]')).toBeNull();
    expect(voiceInputRef.current).not.toBeNull();
  });

  it("keeps Fast visible while moving lower-priority mobile controls into overflow", () => {
    expect(
      shouldMoveComposerControlToMobileOverflow({
        kind: "toggle",
        label: "Fast",
        isSelected: true,
      }),
    ).toBe(false);
    expect(
      shouldMoveComposerControlToMobileOverflow({
        kind: "toggle",
        label: "Work",
        isSelected: false,
      }),
    ).toBe(false);
    expect(
      shouldMoveComposerControlToMobileOverflow({
        value: "Auto",
        options: ["Auto"],
        iconKind: "permission",
      }),
    ).toBe(true);
  });

  it("keeps a single permission control inline in compact mode and only opens overflow for 2+ controls", () => {
    isCompactClientSurfaceMock.mockReturnValue(true);
    const permissionControl = {
      value: "Auto",
      options: ["Auto", "Full access"],
      iconKind: "permission" as const,
      hideLabelOnWrap: true,
      tier: 1,
    };
    const single = render(
      <ThreadComposer
        compact
        controls={[permissionControl]}
        placeholder="Send a message..."
        prompt=""
        submitDisabled
        submitLabel="Send"
        onPromptChange={vi.fn<() => void>()}
        onSubmit={vi.fn<() => void>()}
      />,
    );
    expect(single.queryByRole("button", { name: "Composer controls" })).not.toBeInTheDocument();
    single.unmount();

    const multi = render(
      <ThreadComposer
        compact
        controls={[
          permissionControl,
          {
            value: "Review",
            options: ["Review", "Auto"],
            iconKind: "permission" as const,
            hideLabelOnWrap: true,
            tier: 1,
          },
        ]}
        placeholder="Send a message..."
        prompt=""
        submitDisabled
        submitLabel="Send"
        onPromptChange={vi.fn<() => void>()}
        onSubmit={vi.fn<() => void>()}
      />,
    );
    expect(multi.getByRole("button", { name: "Composer controls" })).toBeInTheDocument();
  });

  it("does not hide labels just because they are eligible to hide on wrap", () => {
    renderComposer();

    expect(visibleText("Auto")).toBeVisible();
    expect(visibleText("Plan")).toBeVisible();
  });

  it("fills the height its parent gives it only when fillHeight is set", () => {
    const base = {
      controls: composerControls(),
      placeholder: "Send a message...",
      prompt: "",
      submitDisabled: true,
      submitLabel: "Send message",
      onPromptChange: vi.fn<(value: string) => void>(),
      onSubmit: vi.fn<() => void>(),
    };
    const plain = render(<ThreadComposer {...base} />);
    const plainRoot = plain.container.querySelector("[data-poracode-composer]");
    expect(plainRoot?.hasAttribute("data-fill-height")).toBe(false);
    expect(plainRoot?.hasAttribute("class")).toBe(false);
    const plainHost = plain.container.querySelector("[data-composer-input-anchor]");
    expect(plainHost?.hasAttribute("class")).toBe(false);
    const plainShell = plain.container.querySelector(".poracode-composer-shell");
    expect(plainShell?.className).not.toContain("flex-1");
    const plainHtml = plain.container.innerHTML;
    plain.unmount();

    const filled = render(<ThreadComposer {...base} fillHeight />);
    const root = filled.container.querySelector("[data-poracode-composer]");
    expect(root?.hasAttribute("data-fill-height")).toBe(true);
    expect(root).toHaveClass("flex", "h-full", "min-h-0", "flex-1", "flex-col");
    expect(filled.container.querySelector(".poracode-composer-shell")).toHaveClass(
      "flex",
      "min-h-0",
      "flex-1",
      "flex-col",
    );
    // The input anchor takes the free height, scrolls when the text is long, and
    // lifts the compact one-line max-height cap.
    expect(filled.container.querySelector("[data-composer-input-anchor]")).toHaveClass(
      "min-h-0",
      "flex-1",
      "overflow-y-auto",
      "!max-h-none",
    );
    // The toolbar is still the shell's last child, below the stretched input.
    const shell = filled.container.querySelector(".poracode-composer-shell");
    expect(shell?.lastElementChild?.classList.contains("poracode-composer-toolbar")).toBe(true);
    expect(filled.container.innerHTML).not.toBe(plainHtml);
  });

  it("mounts a collapsed leading action beside the input anchor", () => {
    const view = render(
      <ThreadComposer
        collapsedLeadingAction={<button type="button">Attach media</button>}
        controls={composerControls()}
        placeholder="Send a message..."
        prompt=""
        submitDisabled
        submitLabel="Send message"
        onPromptChange={vi.fn<(value: string) => void>()}
        onSubmit={vi.fn<() => void>()}
      />,
    );

    const action = screen.getByRole("button", { name: "Attach media" });
    const wrapper = action.parentElement;
    expect(wrapper).toHaveClass("poracode-composer-collapsed-add");
    expect(wrapper?.parentElement).toHaveClass("poracode-composer-shell");
    expect(action.closest("[data-composer-input-anchor]")).toBeNull();

    view.rerender(
      <ThreadComposer
        controls={composerControls()}
        placeholder="Send a message..."
        prompt=""
        submitDisabled
        submitLabel="Send message"
        onPromptChange={vi.fn<(value: string) => void>()}
        onSubmit={vi.fn<() => void>()}
      />,
    );
    expect(view.container.querySelector(".poracode-composer-collapsed-add")).toBeNull();
  });

  it("adds Plan from the plus menu and removes it from the controls row", () => {
    function Composer() {
      const [isPlanMode, setIsPlanMode] = useState(false);
      const control = planWorkToggle({
        isPlanMode,
        isDisabled: false,
        onChange: setIsPlanMode,
      });
      return (
        <ThreadComposer
          controls={[control]}
          placeholder="Send a message..."
          prompt=""
          submitDisabled
          submitLabel="Send message"
          onPromptChange={() => {}}
          onSubmit={() => {}}
          afterControls={
            <ComposerAddMenu
              mcpServers={[]}
              onPickFiles={() => {}}
              planControl={[control].find(isPlanModeControl)}
            />
          }
        />
      );
    }
    const { container } = render(<Composer />);
    expect(screen.queryByText("Work")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove Plan" })).not.toBeInTheDocument();
    expect(
      container.querySelectorAll('[aria-hidden="true"] .poracode-composer-toggle'),
    ).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Add attachment or capability" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Plan" }));
    const plan = screen.getByRole("button", { name: "Remove Plan" });
    expect(plan.closest(".poracode-composer-toolbar")).not.toBeNull();
    expect(plan.querySelector(".lucide-x")).not.toBeNull();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Plan" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add attachment or capability" }));
    const selectedPlan = screen.getByRole("menuitemcheckbox", { name: "Plan" });
    expect(selectedPlan).toHaveAttribute("aria-checked", "true");
    fireEvent.click(selectedPlan);
    expect(screen.queryByRole("button", { name: "Remove Plan" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add attachment or capability" }));
    const unselectedPlan = screen.getByRole("menuitemcheckbox", { name: "Plan" });
    expect(unselectedPlan).toHaveAttribute("aria-checked", "false");
    fireEvent.click(unselectedPlan);
    fireEvent.click(screen.getByRole("button", { name: "Remove Plan" }));
    expect(screen.queryByRole("button", { name: "Remove Plan" })).not.toBeInTheDocument();
    expect(screen.queryByText("Work")).not.toBeInTheDocument();
  });

  it("keeps the Plan chip disabled while its mode cannot change", () => {
    const onChange = vi.fn<(selected: boolean) => void>();
    renderComposer([
      { kind: "toggle", label: "Plan", isSelected: true, isDisabled: true, onChange },
    ]);
    const plan = screen.getByRole("button", { name: "Remove Plan" });
    expect(plan).toBeDisabled();
    fireEvent.click(plan);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("hides eligible labels when resize measurement requires a collapsed level", () => {
    const { container } = renderComposer();
    const controls = container.querySelector<HTMLElement>(".poracode-composer-toolbar > .relative");
    expect(controls).not.toBeNull();

    setProbeMeasurements(container, [160, 100, 100, 100, 100, 100]);

    act(() => {
      MockResizeObserver.notify(controls!);
    });

    expect(composerToolbar(container)).toHaveAttribute("data-wrap-level", "1");
    expect(visibleText("Auto")).toHaveAttribute("data-collapse-tier", "1");
    expect(visibleText("Plan")).toHaveAttribute("data-collapse-tier", "1");
  });

  it("does not expand collapsed labels again at the same measured width", () => {
    const { container } = renderComposer();
    const controls = container.querySelector<HTMLElement>(".poracode-composer-toolbar > .relative");
    expect(controls).not.toBeNull();

    setProbeMeasurements(container, [101, 100, 100, 100, 100, 100]);

    act(() => {
      MockResizeObserver.notify(controls!);
    });

    expect(composerToolbar(container)).toHaveAttribute("data-wrap-level", "1");

    setProbeMeasurements(container, [100, 100, 100, 100, 100, 100]);

    act(() => {
      MockResizeObserver.notify(controls!);
    });

    expect(composerToolbar(container)).toHaveAttribute("data-wrap-level", "1");

    setProbeMeasurements(container, [101, 100, 100, 100, 100, 100], 101);

    act(() => {
      MockResizeObserver.notify(controls!);
    });

    expect(composerToolbar(container)).toHaveAttribute("data-wrap-level", "0");
  });

  it("does not expand labels while the outer toolbar width is decreasing", () => {
    const { container } = renderComposer();
    const controls = container.querySelector<HTMLElement>(".poracode-composer-toolbar > .relative");
    expect(controls).not.toBeNull();

    setToolbarWidth(container, 200);
    setProbeMeasurements(container, [100, 100, 100, 100, 100, 100]);

    act(() => {
      MockResizeObserver.notify(controls!);
    });

    expect(composerToolbar(container)).toHaveAttribute("data-wrap-level", "0");

    setToolbarWidth(container, 120);
    setProbeMeasurements(container, [121, 100, 100, 100, 100, 100]);

    act(() => {
      MockResizeObserver.notify(controls!);
    });

    expect(composerToolbar(container)).toHaveAttribute("data-wrap-level", "1");
    expect(composerToolbar(container)).toHaveAttribute("data-width-decreasing");

    setProbeMeasurements(container, [110, 100, 100, 100, 100, 100], 130);

    act(() => {
      MockResizeObserver.notify(controls!);
    });

    expect(composerToolbar(container)).toHaveAttribute("data-wrap-level", "1");

    setToolbarWidth(container, 121);

    act(() => {
      MockResizeObserver.notify(controls!);
    });

    expect(composerToolbar(container)).toHaveAttribute("data-wrap-level", "0");
    expect(composerToolbar(container)).not.toHaveAttribute("data-width-decreasing");
  });

  it("can collapse permission labels before mode labels", () => {
    const { container } = renderComposer([
      {
        value: "full-access",
        options: [{ id: "full-access", label: "Full access" }],
        iconKind: "permission",
        hideLabelOnWrap: true,
        tier: 2,
      },
      {
        kind: "toggle",
        label: "Plan",
        isSelected: true,
        hideLabelOnWrap: true,
        tier: 3,
        onChange: vi.fn<(selected: boolean) => void>(),
      },
    ]);
    const controls = container.querySelector<HTMLElement>(".poracode-composer-toolbar > .relative");
    expect(controls).not.toBeNull();

    setProbeMeasurements(container, [160, 160, 100, 100, 100, 100]);

    act(() => {
      MockResizeObserver.notify(controls!);
    });

    expect(composerToolbar(container)).toHaveAttribute("data-wrap-level", "2");
    expect(visibleText("Full access")).toHaveAttribute("data-collapse-tier", "2");
    expect(visibleText("Plan")).toHaveAttribute("data-collapse-tier", "3");
  });

  it("measures the displayed family name without repeating tuple selector labels", () => {
    const { container } = renderComposer([
      {
        kind: "provider-model",
        currentAgentKind: "example",
        currentModel: "opaque-pair",
        hideLabelOnWrap: true,
        onChange: vi.fn<(next: { agentKind: string; model: string }) => void>(),
        providers: [
          {
            kind: "example",
            label: "Example",
            capabilities: {
              models: [
                {
                  id: "opaque-pair",
                  label: "Pair (A very long lead name + A very long sidekick name)",
                },
              ],
              efforts: [],
              modelEfforts: {},
              modes: [],
              approvalPolicies: [],
              sandboxModes: [],
              supportsResume: true,
              supportsDirectInput: true,
              liveInputMode: "server",
              presentationMode: "gui",
              settingDefs: [],
              modelFamilies: [
                {
                  model: "opaque-pair",
                  label: "Pair",
                  bindings: { effort: "config", fast: "config" },
                  selectors: [
                    {
                      id: "mate",
                      labelKey: "modelSelection.sidekick",
                      options: [{ id: "a", label: "A very long sidekick name" }],
                    },
                  ],
                  members: [{ model: "opaque-pair", selections: { mate: "a" } }],
                },
              ],
            },
          },
        ],
      },
    ]);
    expect(screen.getByRole("button", { name: "Select model" })).toHaveTextContent("Pair");
    expect(screen.getByRole("button", { name: "Select model" })).not.toHaveTextContent(
      "sidekick name",
    );
    const expandedProbe = container.querySelector('[data-wrap-level="0"] .probe-wrap-container');
    expect(expandedProbe).toHaveTextContent("Pair");
    expect(expandedProbe).not.toHaveTextContent("sidekick name");
  });

  it("measures the crew name instead of the lead model label when a crew is active", () => {
    const { container } = renderComposer([
      {
        kind: "provider-model",
        currentAgentKind: "example",
        currentModel: "wonder-full",
        hideLabelOnWrap: true,
        tier: 5,
        onChange: vi.fn<(next: { agentKind: string; model: string }) => void>(),
        crewSection: {
          entries: [],
          canCreate: false,
          current: { name: "Muse Crew" },
          currentCrewId: "crew-1",
          onSelect: vi.fn<(choice: { crewId: string } | { newCrew: true }) => void>(),
        },
        providers: [
          {
            kind: "example",
            label: "Example",
            capabilities: {
              models: [
                {
                  id: "wonder-full",
                  label: "Muse Wonder Full 1.0",
                },
              ],
              efforts: [],
              modelEfforts: {},
              modes: [],
              approvalPolicies: [],
              sandboxModes: [],
              supportsResume: true,
              supportsDirectInput: true,
              liveInputMode: "server",
              presentationMode: "gui",
              settingDefs: [],
            },
          },
        ],
      },
    ]);
    expect(screen.getByRole("button", { name: "Select model" })).toHaveTextContent("Muse Crew");
    const expandedProbe = container.querySelector('[data-wrap-level="0"] .probe-wrap-container');
    expect(expandedProbe).toHaveTextContent("Muse Crew");
    expect(expandedProbe).not.toHaveTextContent("Muse Wonder Full 1.0");
  });

  it("labels a thinking-only effort context control", () => {
    renderComposer([
      {
        kind: "effort-context",
        efforts: [],
        contextSizes: [],
        thinkingSupported: true,
        thinkingValue: false,
        onThinkingChange: vi.fn<(selected: boolean) => void>(),
        hideLabelOnWrap: true,
      },
    ]);

    expect(visibleText("Thinking")).toBeVisible();
  });

  it("shows an attachment drop target for supported files", () => {
    const { container } = renderComposerWithAttach(vi.fn<() => void>());
    const shell = container.querySelector<HTMLElement>(".poracode-composer-shell");
    expect(shell).not.toBeNull();

    fireEvent.dragEnter(shell!, {
      dataTransfer: { types: ["Files"], files: [], dropEffect: "copy" },
    });

    expect(screen.getByText("Drop here to attach")).toBeVisible();
  });

  it("attaches files dragged from the project tree", () => {
    const onAttachFiles = vi.fn<(paths: string[]) => void>();
    const { container } = renderComposerWithAttach(onAttachFiles);
    const shell = container.querySelector<HTMLElement>(".poracode-composer-shell");
    expect(shell).not.toBeNull();

    fireEvent.drop(shell!, {
      dataTransfer: {
        types: ["application/poracode-composer-file"],
        files: [],
        getData: (type: string) =>
          type === "application/poracode-composer-file"
            ? JSON.stringify({ path: "src/App.tsx", type: "file" })
            : "",
      },
    });

    expect(onAttachFiles).toHaveBeenCalledWith(["src/App.tsx"]);
  });

  it.each(["panel", "transcript", "input"])(
    "attaches OS files dropped on the %s through the native path bridge",
    (surface) => {
      const onAttachFiles = vi.fn<(paths: string[]) => void>();
      const { container } = render(attachmentPanel(onAttachFiles));
      const panel = container.querySelector("[data-poracode-attachment-drop-target]")!;
      const target =
        surface === "panel"
          ? panel
          : surface === "transcript"
            ? screen.getByText("Transcript")
            : screen.getByRole("textbox");
      const file = new File(["hello"], "notes.txt", { type: "text/plain" });
      const dataTransfer = { types: ["Files"], files: [file], getData: () => "" };
      getDroppedFilePaths.mockReturnValue(["C:\\repo\\notes.txt"]);

      fireEvent.dragEnter(target, { dataTransfer });
      expect(screen.getByText("Drop here to attach")).toBeVisible();
      fireEvent.drop(target, { dataTransfer });

      expect(getDroppedFilePaths).toHaveBeenCalledExactlyOnceWith([file]);
      expect(onAttachFiles).toHaveBeenCalledExactlyOnceWith(["C:\\repo\\notes.txt"]);
      expect(screen.queryByText("Drop here to attach")).not.toBeInTheDocument();
    },
  );

  it("hands OS files to the import handler instead of resolving local paths", () => {
    const onAttachFiles = vi.fn<(paths: string[]) => void>();
    const onImportFiles = vi.fn<(files: File[]) => void>();
    const { container } = render(
      <ThreadComposer
        controls={[]}
        placeholder="Send a message..."
        prompt=""
        submitDisabled
        submitLabel="Send message"
        onAttachFiles={onAttachFiles}
        onImportFiles={onImportFiles}
        onPromptChange={vi.fn<(value: string) => void>()}
        onSubmit={vi.fn<() => void>()}
      />,
    );
    const shell = container.querySelector<HTMLElement>(".poracode-composer-shell")!;
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    const dataTransfer = { types: ["Files"], files: [file], getData: () => "" };

    fireEvent.dragEnter(shell, { dataTransfer });
    expect(screen.getByText("Drop here to attach")).toBeVisible();
    fireEvent.drop(shell, { dataTransfer });

    expect(onImportFiles).toHaveBeenCalledExactlyOnceWith([file]);
    expect(getDroppedFilePaths).not.toHaveBeenCalled();
    expect(onAttachFiles).not.toHaveBeenCalled();
  });

  it("accepts OS file drops but ignores project-tree drags with only an import handler", () => {
    const onImportFiles = vi.fn<(files: File[]) => void>();
    const { container } = render(
      <ThreadComposer
        controls={[]}
        placeholder="Send a message..."
        prompt=""
        submitDisabled
        submitLabel="Send message"
        onImportFiles={onImportFiles}
        onPromptChange={vi.fn<(value: string) => void>()}
        onSubmit={vi.fn<() => void>()}
      />,
    );
    const shell = container.querySelector<HTMLElement>(".poracode-composer-shell")!;
    const treeTransfer = {
      types: ["application/poracode-composer-file"],
      files: [],
      getData: () => JSON.stringify({ path: "src/App.tsx", type: "file" }),
    };

    expect(fireEvent.dragOver(shell, { dataTransfer: treeTransfer })).toBe(true);
    fireEvent.drop(shell, { dataTransfer: treeTransfer });
    expect(onImportFiles).not.toHaveBeenCalled();

    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    expect(fireEvent.dragOver(shell, { dataTransfer: { types: ["Files"], files: [file] } })).toBe(
      false,
    );
    fireEvent.drop(shell, {
      dataTransfer: { types: ["Files"], files: [file], getData: () => "" },
    });
    expect(onImportFiles).toHaveBeenCalledExactlyOnceWith([file]);
  });

  it("attaches a project-tree file once when dropped inside the panel input", () => {
    const onAttachFiles = vi.fn<(paths: string[]) => void>();
    render(attachmentPanel(onAttachFiles));

    fireEvent.drop(screen.getByRole("textbox"), {
      dataTransfer: {
        types: ["application/poracode-composer-file"],
        files: [],
        getData: () => JSON.stringify({ path: "src/App.tsx", type: "file" }),
      },
    });

    expect(onAttachFiles).toHaveBeenCalledExactlyOnceWith(["src/App.tsx"]);
    expect(getDroppedFilePaths).not.toHaveBeenCalled();
  });

  it("keeps the drop prompt while moving between nested elements and clears it on exit", () => {
    const { container } = render(attachmentPanel(vi.fn()));
    const panel = container.querySelector("[data-poracode-attachment-drop-target]")!;
    const transcript = screen.getByText("Transcript");
    const dataTransfer = { types: ["Files"], files: [] };

    fireEvent.dragEnter(panel, { dataTransfer });
    fireEvent.dragEnter(transcript, { dataTransfer });
    fireEvent.dragLeave(panel, { dataTransfer });
    expect(screen.getByText("Drop here to attach")).toBeVisible();
    fireEvent.dragLeave(transcript, { dataTransfer });
    expect(screen.queryByText("Drop here to attach")).not.toBeInTheDocument();
  });

  it.each(["dragend", "blur"])("clears the drop prompt when the window receives %s", (type) => {
    render(attachmentPanel(vi.fn()));
    fireEvent.dragEnter(screen.getByText("Transcript"), {
      dataTransfer: { types: ["Files"], files: [] },
    });
    expect(screen.getByText("Drop here to attach")).toBeVisible();

    fireEvent(window, new Event(type));

    expect(screen.queryByText("Drop here to attach")).not.toBeInTheDocument();
  });

  it("ignores text drags and keeps adjacent panels independent", () => {
    const firstAttach = vi.fn<(paths: string[]) => void>();
    const secondAttach = vi.fn<(paths: string[]) => void>();
    const { container } = render(
      <>
        {attachmentPanel(firstAttach)}
        {attachmentPanel(secondAttach)}
      </>,
    );
    const [first, second] = container.querySelectorAll("[data-poracode-attachment-drop-target]");
    const textTransfer = { types: ["text/plain"], files: [], getData: () => "hello" };
    expect(fireEvent.dragOver(first!, { dataTransfer: textTransfer })).toBe(true);
    fireEvent.dragEnter(first!, { dataTransfer: textTransfer });
    fireEvent.drop(first!, { dataTransfer: textTransfer });
    expect(screen.queryByText("Drop here to attach")).not.toBeInTheDocument();

    const dataTransfer = {
      types: ["application/poracode-composer-file"],
      files: [],
      getData: () => JSON.stringify({ path: "src/App.tsx", type: "file" }),
    };
    fireEvent.dragEnter(second!, { dataTransfer });
    expect(second).toContainElement(screen.getByText("Drop here to attach"));
    expect(first).not.toContainElement(screen.getByText("Drop here to attach"));
    fireEvent.drop(second!, { dataTransfer });
    expect(secondAttach).toHaveBeenCalledExactlyOnceWith(["src/App.tsx"]);
    expect(firstAttach).not.toHaveBeenCalled();
  });

  it("moves the drop listener back to the composer when its scope changes", () => {
    const onAttachFiles = vi.fn<(paths: string[]) => void>();
    const { rerender } = render(attachmentPanel(onAttachFiles));
    const dataTransfer = {
      types: ["application/poracode-composer-file"],
      files: [],
      getData: () => JSON.stringify({ path: "src/App.tsx", type: "file" }),
    };
    fireEvent.dragEnter(screen.getByText("Transcript"), { dataTransfer });
    expect(screen.getByText("Drop here to attach")).toBeVisible();

    rerender(attachmentPanel(onAttachFiles, "composer"));

    expect(screen.queryByText("Drop here to attach")).not.toBeInTheDocument();
    fireEvent.drop(screen.getByText("Transcript"), { dataTransfer });
    expect(onAttachFiles).not.toHaveBeenCalled();
    fireEvent.drop(screen.getByRole("textbox"), { dataTransfer });
    expect(onAttachFiles).toHaveBeenCalledExactlyOnceWith(["src/App.tsx"]);
  });
});

it("keeps one pairing button in the toolbar and measures its summary in every geometry probe", () => {
  const model: ComposerControl = {
    kind: "provider-model",
    providers: [],
    currentAgentKind: "test",
    currentModel: "Pair",
    onChange: vi.fn<() => void>(),
  };
  const pairing: ComposerControl = {
    kind: "effort-context",
    efforts: [],
    contextSizes: [],
    hideLabelOnWrap: true,
    tier: 4,
    familySelection: {
      agentKind: "example",
      effortScope: "primary",
      columns: [
        {
          id: "lead",
          label: "Main",
          icon: null,
          models: {
            options: [{ id: "a", label: "Alpha" }],
            value: "a",
            onChange: vi.fn<() => void>(),
          },
        },
        {
          id: "sidekick",
          label: "Sidekick",
          icon: null,
          models: {
            options: [{ id: "b", label: "Beta" }],
            value: "b",
            onChange: vi.fn<() => void>(),
          },
        },
      ],
    },
  };
  const { container } = renderComposer([model, pairing, ...composerControls()]);
  expect(screen.getAllByRole("button", { name: "Model pairing" })).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Model pairing" })).toHaveTextContent("Alpha + Beta");
  expect(screen.queryByRole("button", { name: "Main" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Sidekick" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Effort and context" })).not.toBeInTheDocument();
  const probes = [...container.querySelectorAll(".probe-wrap-container")];
  expect(probes).toHaveLength(6);
  for (const [level, probe] of probes.entries()) {
    const controls = [
      ...probe.querySelectorAll(".poracode-composer-menu, .poracode-composer-toggle"),
    ];
    expect(controls).toHaveLength(4);
    expect(controls[0]).toHaveTextContent("Pair");
    expect(controls[1]!.textContent).toBe(level < 4 ? "Alpha + Beta" : "");
  }
});

it("measures a toggle's localized label in the geometry probes", () => {
  const { container } = renderComposer([
    {
      kind: "toggle",
      label: "Auto",
      displayLabel: { id: "composer-probe-test-auto", message: "Automatic approvals" },
      iconKind: "permission",
      isSelected: false,
      onChange: vi.fn<(isSelected: boolean) => void>(),
    },
  ]);
  expect(screen.getByRole("button", { name: /Automatic approvals/ })).toBeInTheDocument();
  const probes = [...container.querySelectorAll(".probe-wrap-container")];
  expect(probes.length).toBeGreaterThan(0);
  for (const probe of probes) {
    expect(probe.querySelector(".poracode-composer-toggle")).toHaveTextContent(
      "Automatic approvals",
    );
  }
});

it("keeps ordinary controls in order without adding a pairing or duplicate effort button", () => {
  renderComposer([
    {
      kind: "provider-model",
      providers: [],
      currentAgentKind: "test",
      currentModel: "Solo",
      onChange: vi.fn<() => void>(),
    },
    {
      kind: "effort-context",
      efforts: [{ id: "high", label: "High" }],
      effortValue: "high",
      contextSizes: [],
    },
    { kind: "toggle", label: "Fast", isSelected: false, onChange: vi.fn<() => void>() },
  ]);
  expect(screen.queryByRole("button", { name: "Main" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Sidekick" })).not.toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "Select model" })).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "Effort and context" })).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "Fast" })).toHaveLength(1);
});

describe("ThreadComposer resume button", () => {
  beforeEach(() => {
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  });
  afterEach(() => {
    MockResizeObserver.reset();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  function renderWithResume(props: { onStop?: () => void } = {}) {
    const onPress = vi.fn<() => void>();
    render(
      <ThreadComposer
        controls={[]}
        placeholder="Send a message..."
        prompt=""
        submitDisabled
        submitLabel="Send message"
        resume={{ label: "Resume response", onPress }}
        onPromptChange={vi.fn<(value: string) => void>()}
        onSubmit={vi.fn<() => void>()}
        {...props}
      />,
    );
    return onPress;
  }

  it("takes the empty composer's send slot", () => {
    const onPress = renderWithResume();
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    const button = screen.getByRole("button", { name: "Resume response" });
    expect(button.closest("[data-composer-send]")?.parentElement).toHaveClass(
      "poracode-composer-actions",
    );
    fireEvent.click(button);
    expect(onPress).toHaveBeenCalledOnce();
  });

  it("gives way to Stop while a turn runs", () => {
    renderWithResume({ onStop: vi.fn<() => void>() });
    const button = screen.getByRole("button", { name: "Stop response" });
    expect(button.closest("[data-composer-send]")?.parentElement).toHaveClass(
      "poracode-composer-actions",
    );
    expect(screen.queryByRole("button", { name: "Resume response" })).toBeNull();
  });
});

describe("ThreadComposer detached CSS transition cleanup", () => {
  it("purges multi-property react-aria transition tracking when unmounted mid-transition", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const originalRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;

    const flushAnimationFrames = () => {
      while (rafQueue.length > 0) {
        const batch = rafQueue.splice(0, rafQueue.length);
        for (const callback of batch) {
          callback(performance.now());
        }
      }
    };

    try {
      const { container, unmount } = renderComposer();
      const shell = container.querySelector(".poracode-composer-shell");
      expect(shell).not.toBeNull();

      // Simulate a 4-longhand `border-color` transition starting on the composer
      // shell (`react-aria` listens for `transitionrun` on `document.body` and
      // attaches `{ once: true }` `transitioncancel` on the target).
      const makeTransitionEvent = (type: string, propertyName: string) => {
        const event = new Event(type, { bubbles: true });
        Object.defineProperty(event, "propertyName", { value: propertyName });
        return event;
      };

      shell!.dispatchEvent(makeTransitionEvent("transitionrun", "border-top-color"));
      shell!.dispatchEvent(makeTransitionEvent("transitionrun", "border-right-color"));
      // First canceled longhand consumes `{ once: true }`; second longhand stays
      // stranded in `transitionsByElement`.
      shell!.dispatchEvent(makeTransitionEvent("transitioncancel", "border-top-color"));

      const whileMountedProbe = vi.fn<() => void>();
      runAfterTransition(whileMountedProbe);
      flushAnimationFrames();
      expect(whileMountedProbe).not.toHaveBeenCalled();

      act(() => {
        unmount();
      });
      expect(shell!.isConnected).toBe(false);

      // ThreadComposer's unmount cleanup schedules `runAfterTransition`, whose
      // animation-frame pass purges detached elements from `transitionsByElement`
      // and drains queued callbacks.
      flushAnimationFrames();
      expect(whileMountedProbe).toHaveBeenCalledOnce();

      const afterUnmountProbe = vi.fn<() => void>();
      runAfterTransition(afterUnmountProbe);
      flushAnimationFrames();
      expect(afterUnmountProbe).toHaveBeenCalledOnce();
    } finally {
      globalThis.requestAnimationFrame = originalRaf;
    }
  });
});

function installManualAnimationFrames() {
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;
  const queue = new Map<number, FrameRequestCallback>();
  let nextId = 1;

  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, callback);
    return id;
  }) as typeof requestAnimationFrame;

  globalThis.cancelAnimationFrame = ((id: number) => {
    queue.delete(id);
  }) as typeof cancelAnimationFrame;

  const flush = () => {
    while (queue.size > 0) {
      const entries = [...queue.entries()];
      queue.clear();
      for (const [, callback] of entries) {
        callback(performance.now());
      }
    }
  };

  return {
    flush,
    restore: () => {
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCancelRaf;
    },
  };
}

function modelProviderFixture(): ProviderModelMenuProvider {
  return {
    kind: "codex",
    label: "Codex",
    presentationMode: "gui",
    capabilities: {
      models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
      efforts: [],
      modelEfforts: {},
      modes: ["agent"],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "server",
      presentationMode: "gui",
      settingDefs: [],
    },
  };
}

describe("ThreadComposer menu focus-return cancellation", () => {
  beforeEach(() => {
    isCompactClientSurfaceMock.mockReturnValue(false);
    MockResizeObserver.reset();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it("leaves keyboard dismissal on the only model trigger after the close frame", async () => {
    const raf = installManualAnimationFrames();
    try {
      renderComposer([
        {
          kind: "provider-model",
          providers: [modelProviderFixture()],
          currentAgentKind: "codex",
          currentModel: "gpt-5.4",
          presentationMode: "gui",
          hideLabelOnWrap: true,
          onChange: vi.fn<(next: unknown) => void>(),
        },
      ]);
      const trigger = screen.getByRole("button", { name: "Select model" });
      expect(trigger.parentElement?.closest('[tabindex="0"], [role="button"]')).toBeNull();
      expect(document.querySelectorAll(`[id="${trigger.id}"]`)).toHaveLength(1);
      fireEvent.click(trigger);
      const search = await screen.findByPlaceholderText("Search models...");
      fireEvent.keyDown(search, { key: "Escape" });
      act(() => raf.flush());
      expect(trigger).toHaveFocus();
    } finally {
      raf.restore();
    }
  });

  it("does not dismiss a reopened toolbar menu when a prior close focus-return rAF flushes", async () => {
    const raf = installManualAnimationFrames();
    try {
      renderComposer([
        {
          kind: "provider-model",
          providers: [modelProviderFixture()],
          currentAgentKind: "codex",
          currentModel: "gpt-5.4",
          presentationMode: "gui",
          onChange: vi.fn<(next: unknown) => void>(),
        },
      ]);

      const trigger = screen.getByRole("button", { name: "Select model" });
      fireEvent.pointerDown(trigger);
      fireEvent.click(trigger, { detail: 1 });
      const search = await screen.findByPlaceholderText("Search models...");
      expect(screen.getByRole("listbox", { name: "Models" })).toBeInTheDocument();

      // Close via Escape, queuing `returnFocusToInput`, and reopen before that frame runs.
      fireEvent.keyDown(search, { key: "Escape" });
      expect(screen.queryByRole("listbox")).toBeNull();

      fireEvent.pointerDown(trigger);
      fireEvent.click(trigger, { detail: 1 });
      expect(await screen.findByPlaceholderText("Search models...")).toBeInTheDocument();
      expect(screen.getByRole("listbox", { name: "Models" })).toBeInTheDocument();
      expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull();

      act(() => {
        raf.flush();
      });

      expect(screen.getByRole("listbox", { name: "Models" })).toBeInTheDocument();
      expect(screen.getByPlaceholderText("Search models...")).toBeInTheDocument();
    } finally {
      raf.restore();
    }
  });

  it("does not steal focus from another overlay opened before the close rAF flushes, while still refocusing on normal close", async () => {
    const raf = installManualAnimationFrames();
    const externalDialog = document.createElement("div");
    externalDialog.setAttribute("role", "dialog");
    externalDialog.tabIndex = -1;
    try {
      renderComposer([
        {
          value: "auto",
          options: [
            { id: "auto", label: "Auto" },
            { id: "ask", label: "Ask" },
          ],
          hideLabelOnWrap: true,
          onChange: vi.fn<(value: string) => void>(),
        },
      ]);

      const trigger = screen.getByRole("button", { name: "Select" });
      fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole("option", { name: "Ask" }));
      expect(screen.queryByRole("listbox")).toBeNull();

      document.body.appendChild(externalDialog);
      act(() => {
        externalDialog.focus();
      });
      expect(externalDialog).toHaveFocus();

      act(() => {
        raf.flush();
      });
      expect(externalDialog).toHaveFocus();

      externalDialog.remove();

      fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole("option", { name: "Ask" }));
      expect(screen.queryByRole("listbox")).toBeNull();

      act(() => {
        raf.flush();
      });
      expect(screen.getByRole("textbox")).toHaveFocus();
    } finally {
      externalDialog.remove();
      raf.restore();
    }
  });
});
