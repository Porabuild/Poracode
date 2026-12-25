import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { AgentStatus } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/components/providers/opencode";
import "@/renderer/components/providers/grok";
import { buildProviderModelMenuProviders } from "@/renderer/components/thread/buildModelPickerControls";
import { registerModelDescriptionFormatter } from "@/renderer/components/providers/modelDescription";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { ProviderModelMenu, type ProviderModelMenuProvider } from "./ProviderModelMenu";

const layoutMock = vi.hoisted(() => ({ compact: false }));

vi.mock("@/renderer/adaptiveLayout", () => ({
  useCompactLayout: () => layoutMock.compact,
}));

function makeProvider(modelCount: number): ProviderModelMenuProvider {
  return makeNamedProvider("codex", "Codex", modelCount);
}

function makeNamedProvider(
  kind: string,
  label: string,
  modelCount: number,
): ProviderModelMenuProvider {
  return {
    kind,
    label,
    capabilities: {
      models: Array.from({ length: modelCount }, (_, index) => ({
        id: `model-${index + 1}`,
        label: `Model ${index + 1}`,
      })),
      efforts: [],
      modelEfforts: {},
      modes: ["agent"],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "terminal",
      presentationMode: "terminal",
      settingDefs: [],
    },
  };
}

function makeSubProviderBackedProvider(): ProviderModelMenuProvider {
  const models = [
    ...Array.from({ length: 40 }, (_, index) => ({
      id: `github-copilot/model-${index + 1}`,
      label: `Copilot Model ${index + 1}`,
    })),
    ...Array.from({ length: 40 }, (_, index) => ({
      id: `openai/model-${index + 1}`,
      label: `OpenAI Model ${index + 1}`,
    })),
  ];

  return {
    kind: "opencode",
    label: "OpenCode",
    capabilities: {
      models,
      subProviders: [
        { id: "github-copilot", label: "Copilot" },
        { id: "openai", label: "OpenAI" },
      ],
      efforts: [],
      modelEfforts: {},
      modes: ["agent"],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "terminal",
      presentationMode: "terminal",
      settingDefs: [],
    },
  };
}

function makeCursorProvider(): ProviderModelMenuProvider {
  return {
    kind: "cursor",
    label: "Cursor",
    capabilities: {
      models: [
        { id: "auto", label: "Auto" },
        { id: "composer-2", label: "Composer 2" },
        { id: "gpt-5.5", label: "GPT-5.5" },
        { id: "gpt-5.1-codex-max", label: "Codex 5.1 Max" },
      ],
      contextSizes: [
        { id: "272k", label: "272K" },
        { id: "1m", label: "1M" },
      ],
      modelContextSizes: {
        "gpt-5.5": ["272k", "1m"],
      },
      fastModels: ["composer-2", "gpt-5.5"],
      efforts: ["high"],
      modelEfforts: {
        auto: [],
        "composer-2": [],
        "gpt-5.5": ["high"],
        "gpt-5.1-codex-max": ["low", "medium", "high", "xhigh"],
      },
      modes: ["agent"],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "terminal",
      presentationMode: "terminal",
      settingDefs: [],
    },
  };
}

function hasComposedHeader(providerLabel: string, subProviderLabel: string): boolean {
  return screen.getAllByText(providerLabel).some((element) => {
    const headerText = element.closest('[role="presentation"]')?.textContent ?? "";
    return headerText.includes(providerLabel) && headerText.includes(subProviderLabel);
  });
}

describe("ProviderModelMenu", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  beforeEach(() => {
    layoutMock.compact = false;
    useSharedSettings.setState({
      favoriteModels: [],
      recentModels: [],
      hiddenModels: {},
      providerConfigs: {},
      providerModelPreferences: {},
    });
  });

  it.each([
    { kind: "grok", cliAuth: "authenticated", sdkAuth: "authenticated" },
    { kind: "grok:work", cliAuth: "missing", sdkAuth: "authenticated" },
    { kind: "grok:work", cliAuth: "authenticated", sdkAuth: "missing" },
  ] as const)(
    "groups explicit runtime picks for $kind with CLI $cliAuth and SDK $sdkAuth",
    async ({ kind, cliAuth, sdkAuth }) => {
      const label = kind === "grok" ? "Grok Build" : "Grok Build Work";
      const grok = makeNamedProvider(kind, label, 0);
      const model = { id: "shared-model", label: "Shared model" };
      const capabilities = {
        ...grok.capabilities,
        models: [model],
        presentationModes: ["terminal", "gui"] as const,
      };
      const status = {
        ...grok,
        installed: true,
        authState: cliAuth,
        capabilities: {
          ...capabilities,
          presentationModes: [...capabilities.presentationModes],
          presentationCapabilities: { terminal: { runtimeLabel: "CLI", models: [model] } },
        },
        runtimeVariants: Object.fromEntries(
          ["acp", "sdk"].map((runtime) => [
            runtime,
            {
              installed: true,
              presentationMode: "gui" as const,
              authState: runtime === "acp" ? cliAuth : sdkAuth,
              authUsesProviderLogin: runtime === "acp",
              capabilities: {
                ...capabilities,
                presentationModes: ["gui" as const],
                runtimeLabel: runtime.toUpperCase(),
              },
            },
          ]),
        ),
      };
      const olderHostStatus = { ...status, kind: "cursor:work", label: "Cursor Work" };
      const providers = buildProviderModelMenuProviders([status, olderHostStatus], {
        includeAlternatePresentations: true,
      });
      const onChange = vi.fn<(next: { agentKind: string; model: string }) => void>();
      render(
        <ProviderModelMenu
          providers={providers}
          currentAgentKind={kind}
          currentModel={model.id}
          presentationMode="gui"
          currentRuntimeVariant="acp"
          onChange={onChange}
        />,
      );

      for (const [mode, variant] of [
        ["terminal", "cli"],
        ["gui", "acp"],
        ["gui", "sdk"],
      ] as const) {
        if (variant === "sdk" && sdkAuth === "missing") continue;
        fireEvent.click(screen.getByRole("button", { name: "Select model" }));
        const listbox = await screen.findByRole("listbox", { name: "Models" });
        expect(within(listbox).getAllByText(label)).toHaveLength(1);
        expect(within(listbox).getAllByRole("option")).toHaveLength(sdkAuth === "missing" ? 2 : 3);
        expect(within(listbox).queryAllByRole("option", { name: /SDK/u })).toHaveLength(
          sdkAuth === "missing" ? 0 : 1,
        );
        expect(within(listbox).queryByText(/Cursor|Grok Build .*SDK/u)).toBeNull();
        const option = within(listbox).getByRole("option", {
          name: `Shared model · ${variant.toUpperCase()}`,
        });
        expect(option).toHaveAttribute("aria-selected", String(variant === "acp"));
        fireEvent.click(option);
        expect(onChange).toHaveBeenLastCalledWith({
          agentKind: kind,
          model: model.id,
          presentationMode: mode,
          ...(mode === "gui" ? { runtimeVariant: variant } : {}),
          selectionIntent: "exact",
        });
        await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
      }
    },
  );

  it.each(["grok", "grok:work"])("omits saved SDK shortcuts while %s needs a key", async (kind) => {
    const favorite = {
      agentKind: kind,
      modelId: "sdk-favorite",
      presentationMode: "gui" as const,
      runtimeVariant: "sdk",
    };
    const recent = { ...favorite, modelId: "sdk-recent" };
    useSharedSettings.setState({ favoriteModels: [favorite], recentModels: [recent] });

    const grok = makeNamedProvider(kind, "Grok Build", 1);
    const providers = buildProviderModelMenuProviders(
      [
        { ...makeProvider(1), installed: true, authState: "authenticated" },
        {
          ...grok,
          installed: true,
          authState: "authenticated",
          capabilities: { ...grok.capabilities, presentationMode: "gui" },
          runtimeVariants: {
            acp: {
              presentationMode: "gui",
              installed: true,
              authState: "authenticated",
              authUsesProviderLogin: true,
              capabilities: grok.capabilities,
            },
            sdk: {
              presentationMode: "gui",
              installed: true,
              authState: "missing",
              authUsesProviderLogin: false,
              capabilities: grok.capabilities,
            },
          },
        },
      ],
      { includeRuntimeVariants: true },
    );
    render(
      <ProviderModelMenu
        providers={providers}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).getAllByRole("option")).toHaveLength(2);
    expect(within(listbox).queryByText(/SDK|Favorites|Recent/u)).toBeNull();
  });

  it.each([false, true])("navigates past duplicate model IDs (compact: %s)", async (compact) => {
    layoutMock.compact = compact;
    const provider = makeNamedProvider("test-agent", "Test Agent", 0);
    provider.capabilities.models = [
      { id: "auto", label: "Auto", description: "1x" },
      { id: "auto", label: "Auto", description: "1x" },
      { id: "other", label: "Other model" },
    ];
    const onChange = vi.fn<(next: { agentKind: string; model: string }) => void>();
    render(
      <ProviderModelMenu
        providers={[provider]}
        currentAgentKind="test-agent"
        currentModel="auto"
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).getAllByRole("option")).toHaveLength(2);
    const search = screen.getByRole("combobox");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith({
      agentKind: "test-agent",
      model: "other",
      selectionIntent: "exact",
    });
  });

  it.each([
    { surface: "extension", width: 320 },
    { surface: "extension", width: 360 },
    { surface: "sidebar-preview", width: 320 },
    { surface: "sidebar-preview", width: 360 },
    { surface: "desktop", width: 1024 },
  ])("keeps model favorites usable in $surface at $width px", async ({ surface, width }) => {
    vi.stubGlobal("innerWidth", width);
    layoutMock.compact = width < 768;
    if (surface === "extension") vi.stubEnv("VITE_PORACODE_BUILD_TARGET", "extension");
    if (surface === "sidebar-preview") {
      window.history.replaceState(null, "", "/?surface=chat-sidebar");
    }
    render(
      <ProviderModelMenu
        providers={[makeNamedProvider("test-agent", "Test Agent", 2)]}
        currentAgentKind="test-agent"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(listbox).not.toHaveAttribute("data-mobile", "true");
    const popover = listbox.closest(".popover");
    expect(popover).toHaveClass("w-96", "p-0");
    // jsdom cannot measure layout; assert the actual popover's viewport cap
    // and exercise the trailing control, leaving bounding boxes to browser QA.
    expect(popover?.classList.contains("max-w-[calc(100vw-2rem)]")).toBe(surface !== "desktop");
    const favorites = await screen.findAllByRole("button", { name: "Add to favorites" });
    fireEvent.click(favorites[0]!);
    expect(screen.getByRole("button", { name: "Remove from favorites" })).toBeInTheDocument();
    expect(useSharedSettings.getState().favoriteModels).toEqual([
      expect.objectContaining({ agentKind: "test-agent", modelId: "model-1" }),
    ]);
  });

  it("uses divider headers without an initial hover highlight in the mobile drawer", async () => {
    layoutMock.compact = true;
    render(
      <ProviderModelMenu
        providers={[makeSubProviderBackedProvider(), makeNamedProvider("codex", "Codex", 2)]}
        currentAgentKind="opencode"
        currentModel="github-copilot/model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(listbox).toHaveAttribute("data-mobile", "true");
    expect(listbox.querySelector('[role="option"][aria-selected="true"]')).not.toHaveAttribute(
      "data-active",
    );

    const providerHeader = within(listbox)
      .getAllByText("OpenCode")
      .map((label) => label.closest('[role="presentation"]'))
      .find(Boolean);
    const subProviderHeader = within(listbox)
      .getAllByText("Copilot")
      .map((label) => label.closest('[role="presentation"]'))
      .find(Boolean);
    expect(providerHeader).toHaveClass(
      "poracode-model-menu-header",
      "poracode-model-menu-header--provider",
    );
    expect(subProviderHeader).toHaveClass(
      "poracode-model-menu-header",
      "poracode-model-menu-header--sub",
    );

    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(listbox.querySelector('[data-active="true"]')).not.toBeNull();
  });

  it("removes a recent shortcut in the mobile drawer without focusing search", async () => {
    layoutMock.compact = true;
    useSharedSettings.setState({
      recentModels: [{ agentKind: "other", modelId: "model-2", presentationMode: "gui" }],
    });
    const onChange = vi.fn<(next: { agentKind: string; model: string }) => void>();
    render(
      <ProviderModelMenu
        providers={[makeNamedProvider("agent", "Agent", 2), makeNamedProvider("other", "Other", 2)]}
        currentAgentKind="agent"
        currentModel="model-1"
        presentationMode="gui"
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(listbox).toHaveAttribute("data-mobile", "true");
    const search = screen.getByRole("combobox");
    expect(search).not.toHaveFocus();
    fireEvent.change(search, { target: { value: "Model 2" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove from recent" }));

    expect(useSharedSettings.getState().recentModels).toEqual([]);
    expect(search).toHaveValue("Model 2");
    expect(search).not.toHaveFocus();
    expect(listbox).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove from recent" })).not.toBeInTheDocument();
    expect(within(listbox).getAllByText("Model 2")).not.toHaveLength(0);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("uses a renamed Cursor profile label for the trigger badge", () => {
    const provider = makeCursorProvider();
    provider.kind = "cursor:work";
    provider.label = "Cursor Day job";
    render(
      <ProviderModelMenu
        providers={[provider]}
        currentAgentKind="cursor:work"
        currentModel="gpt-5.1-codex"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Select model" });
    expect(trigger).toHaveTextContent("D");
    expect(trigger).not.toHaveTextContent("W");
    expect(trigger).toHaveTextContent("Codex 5.1 Max");
  });

  it("hides the list scrollbar for long model lists", async () => {
    render(
      <ProviderModelMenu
        providers={[makeProvider(500)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(listbox).toHaveClass("no-scrollbar");
    expect(listbox.querySelector(".poracode-model-menu-bottom-spacer")).toHaveAttribute(
      "data-scroll-end-gap",
      "6",
    );
    expect(screen.queryByText("Model 500")).not.toBeInTheDocument();

    fireEvent.scroll(listbox, { target: { scrollTop: 500 * 28 } });

    expect(await screen.findByText("Model 500")).toBeInTheDocument();
  });

  it("keeps the desktop popover width fixed while windowing model rows", async () => {
    render(
      <ProviderModelMenu
        providers={[makeProvider(500)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    const fixedWidthPopover = listbox.closest(".w-96");
    expect(fixedWidthPopover).not.toBeNull();

    fireEvent.scroll(listbox, { target: { scrollTop: 500 * 28 } });

    expect(await screen.findByText("Model 500")).toBeInTheDocument();
    expect(listbox.closest(".w-96")).toBe(fixedWidthPopover);
  });

  it("navigates and selects search results without moving focus out of search", async () => {
    const onChange = vi.fn<(next: { agentKind: string; model: string }) => void>();
    render(
      <ProviderModelMenu
        providers={[makeProvider(3)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const search = await screen.findByPlaceholderText("Search models...");
    const listbox = screen.getByRole("listbox", { name: "Models" });
    await waitFor(() => expect(search).toHaveFocus());

    fireEvent.keyDown(search, { key: "ArrowDown" });

    expect(search).toHaveFocus();
    expect(listbox).toHaveAttribute("aria-activedescendant", expect.stringContaining("model-2"));
    expect(search).toHaveAttribute("aria-controls", listbox.id);
    expect(search).toHaveAttribute("aria-activedescendant", expect.stringContaining("model-2"));

    fireEvent.keyDown(search, { key: "ArrowUp" });

    expect(search).toHaveFocus();
    expect(listbox).toHaveAttribute("aria-activedescendant", expect.stringContaining("model-1"));

    fireEvent.change(search, { target: { value: "Model 3" } });
    await waitFor(() => expect(within(listbox).getAllByRole("option")).toHaveLength(1));
    expect(search).toHaveFocus();

    fireEvent.keyDown(search, { key: "Enter" });

    expect(onChange).toHaveBeenCalledWith({
      agentKind: "codex",
      model: "model-3",
      selectionIntent: "exact",
    });
  });

  it("selects from the current query when Enter follows typing immediately", async () => {
    const onChange = vi.fn<(next: { agentKind: string; model: string }) => void>();
    render(
      <ProviderModelMenu
        providers={[makeProvider(3)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const search = await screen.findByPlaceholderText("Search models...");

    fireEvent.change(search, { target: { value: "No match" } });
    await screen.findByText("No models found");
    expect(search).not.toHaveAttribute("aria-activedescendant");

    fireEvent.change(search, { target: { value: "Model 3" } });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(onChange).toHaveBeenCalledWith({
      agentKind: "codex",
      model: "model-3",
      selectionIntent: "exact",
    });
  });

  it("renders normalized model rate descriptions as muted row hints", async () => {
    const provider = makeProvider(1);
    provider.capabilities.models = [
      {
        id: "opus",
        label: "Opus",
        description: "2x",
      },
    ];

    render(
      <ProviderModelMenu
        providers={[provider]}
        currentAgentKind="codex"
        currentModel="opus"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    expect(await screen.findByRole("option", { name: /Opus/u })).toHaveTextContent("· 2x");
  });

  it("truncates the muted row hint instead of collapsing the model name", async () => {
    const provider = makeProvider(1);
    provider.capabilities.models = [
      {
        id: "pair",
        label: "Fusion · Claude Opus 5.5 · SWE-2",
      },
    ];

    render(
      <ProviderModelMenu
        providers={[provider]}
        currentAgentKind="codex"
        currentModel="pair"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const row = await screen.findByRole("option", { name: /Fusion/u });
    const hint = within(row).getByText("· Claude Opus 5.5 · SWE-2");
    // The hint absorbs the overflow; a shrink-0 hint squeezed the name to "F…".
    expect(hint).toHaveClass("min-w-0", "truncate");
    expect(hint).not.toHaveClass("shrink-0");
  });

  it("shows each fast-capable model's saved Fast preference", async () => {
    const provider = makeProvider(2);
    provider.capabilities.fastModels = ["model-1", "model-2"];
    useSharedSettings.setState({
      providerModelPreferences: {
        codex: {
          "model-1": { fast: false },
          "model-2": { fast: true },
        },
      },
    });

    render(
      <ProviderModelMenu
        providers={[provider]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).getByRole("img", { name: "Supports Fast mode" })).toBeInTheDocument();
    expect(within(listbox).getByRole("img", { name: "Fast mode" })).toBeInTheDocument();
  });

  it("uses the model default when a saved preference omits Fast", async () => {
    const provider = makeProvider(1);
    provider.capabilities.fastModels = ["model-1"];
    useSharedSettings.setState({
      providerConfigs: { codex: { model: "model-1", fast: false } },
      providerModelPreferences: { codex: { "model-1": { effort: "high" } } },
    });

    render(
      <ProviderModelMenu
        providers={[provider]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).getByRole("img", { name: "Fast mode" })).toBeInTheDocument();
  });

  it("ignores provider prose model descriptions", async () => {
    const provider = makeProvider(1);
    provider.capabilities.models = [
      {
        id: "opus",
        label: "Opus",
        description: "2x Factory token rate",
      },
    ];

    render(
      <ProviderModelMenu
        providers={[provider]}
        currentAgentKind="codex"
        currentModel="opus"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    expect(await screen.findByRole("option", { name: /Opus/u })).toHaveTextContent("Opus");
    expect(screen.getByRole("option", { name: /Opus/u })).not.toHaveTextContent("Factory");
  });

  it("keeps raw model descriptions available without rendering them in the row", async () => {
    const provider = makeProvider(1);
    provider.capabilities.models = [
      {
        id: "opus",
        label: "Opus",
        description: "2x",
        tooltipDescription: "2x Factory token rate",
      },
    ];

    render(
      <ProviderModelMenu
        providers={[provider]}
        currentAgentKind="codex"
        currentModel="opus"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const row = await screen.findByRole("option", { name: /Opus/u });
    expect(row).toHaveTextContent("· 2x");
    expect(screen.queryByText("2x Factory token rate")).not.toBeInTheDocument();
  });

  it("keeps the current provider header rendered while scrolling deep into a long section", async () => {
    render(
      <ProviderModelMenu
        providers={[
          makeNamedProvider("codex", "Codex Long", 500),
          makeNamedProvider("claude", "Claude Short", 3),
        ]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    fireEvent.scroll(listbox, { target: { scrollTop: 220 * 28 } });

    expect(await screen.findByText("Codex Long")).toBeInTheDocument();
  });

  it("keeps the outgoing sticky header until the next provider header fully reaches the top", async () => {
    render(
      <ProviderModelMenu
        providers={[
          makeNamedProvider("claude", "Claude", 3),
          makeNamedProvider("codex", "Codex", 3),
        ]}
        currentAgentKind="claude"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    fireEvent.scroll(listbox, { target: { scrollTop: 32 + 3 * 28 - 1 } });

    await waitFor(() => {
      const stickyHeader = document.body.querySelector("[data-sticky-windowed-header]");
      expect(stickyHeader).not.toBeNull();
      expect(stickyHeader).toHaveClass("h-0");
      expect(stickyHeader).toHaveTextContent("Claude");
    });
    expect(
      within(listbox)
        .getAllByText("Claude")
        .some((element) =>
          element.closest('[role="presentation"]')?.classList.contains("invisible"),
        ),
    ).toBe(true);
    expect(within(listbox).getByText("Codex").closest('[role="presentation"]')).toHaveClass(
      "relative",
      "z-30",
    );

    fireEvent.scroll(listbox, { target: { scrollTop: 32 + 3 * 28 } });

    await waitFor(() => {
      expect(document.body.querySelector("[data-sticky-windowed-header]")).toBeNull();
    });
    const codexHeaderAtBoundary = within(listbox)
      .getByText("Codex")
      .closest('[role="presentation"]');
    expect(codexHeaderAtBoundary).toHaveClass("relative", "z-30");
    expect(codexHeaderAtBoundary).not.toHaveClass("invisible");

    fireEvent.scroll(listbox, { target: { scrollTop: 32 + 3 * 28 + 1 } });

    await waitFor(() => {
      const stickyHeader = document.body.querySelector("[data-sticky-windowed-header]");
      expect(stickyHeader).not.toBeNull();
      expect(stickyHeader).toHaveTextContent("Codex");
    });
    expect(
      within(listbox)
        .getAllByText("Codex")
        .some((element) =>
          element.closest('[role="presentation"]')?.classList.contains("invisible"),
        ),
    ).toBe(true);
  });

  it("renders the active sub-provider in the sticky provider header while scrolling", async () => {
    render(
      <ProviderModelMenu
        providers={[makeSubProviderBackedProvider(), makeNamedProvider("claude", "Claude", 3)]}
        currentAgentKind="opencode"
        currentModel="github-copilot/model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    fireEvent.scroll(listbox, { target: { scrollTop: 8 * 28 } });

    await waitFor(() => expect(hasComposedHeader("OpenCode", "Copilot")).toBe(true));

    fireEvent.scroll(listbox, { target: { scrollTop: 32 + 32 + 40 * 28 - 1 } });

    const incomingSubHeader = within(listbox).getByText("OpenAI").closest('[role="presentation"]');
    expect(incomingSubHeader).not.toHaveClass("relative", "z-30", "invisible");

    fireEvent.scroll(listbox, { target: { scrollTop: 52 * 28 } });

    await waitFor(() => expect(hasComposedHeader("OpenCode", "OpenAI")).toBe(true));
  });

  it("filters long model lists by search", async () => {
    render(
      <ProviderModelMenu
        providers={[makeProvider(500)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    fireEvent.change(await screen.findByPlaceholderText("Search models..."), {
      target: { value: "model 500" },
    });

    expect(await screen.findByText("Model 500")).toBeInTheDocument();
    expect(screen.queryByText("Model 499")).not.toBeInTheDocument();
  });

  it("window-renders model lists instead of switching render paths by size", async () => {
    render(
      <ProviderModelMenu
        providers={[makeProvider(3)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(listbox).toHaveClass("no-scrollbar");
    expect(screen.getByText("Model 3")).toBeInTheDocument();
  });

  it("selects models for provider kinds containing colons", async () => {
    const onChange = vi.fn<(next: { agentKind: string; model: string }) => void>();

    render(
      <ProviderModelMenu
        providers={[makeNamedProvider("acp-generic:glm-acp-agent", "GLM Agent", 2)]}
        currentAgentKind="acp-generic:glm-acp-agent"
        currentModel="model-1"
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    fireEvent.click(await screen.findByText("Model 2"));

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith({
        agentKind: "acp-generic:glm-acp-agent",
        model: "model-2",
        selectionIntent: "exact",
      });
    });
  });

  it("resets the window when a long list shrinks so rows do not render blank", async () => {
    const { rerender } = render(
      <ProviderModelMenu
        providers={[makeProvider(500)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    fireEvent.scroll(listbox, { target: { scrollTop: 500 * 28 } });

    rerender(
      <ProviderModelMenu
        providers={[makeProvider(3)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    const rerenderedListbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(rerenderedListbox).getAllByRole("option").length).toBeGreaterThan(0);
  });

  it("aggregates favorites into a sticky section when multiple providers are visible", async () => {
    render(
      <ProviderModelMenu
        providers={[
          makeNamedProvider("codex", "Codex", 3),
          makeNamedProvider("claude", "Claude", 3),
        ]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Select model" });
    fireEvent.click(trigger);

    const addButtons = await screen.findAllByRole("button", { name: "Add to favorites" });
    fireEvent.click(addButtons[1]!);

    expect(screen.queryByText("Favorites")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove from favorites" })).toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(trigger);

    expect((await screen.findAllByText("Favorites")).length).toBeGreaterThan(0);
  });

  it("shows shortcut provider icons before model and sub-provider labels", async () => {
    useSharedSettings.setState({
      favoriteModels: [
        { agentKind: "opencode", modelId: "github-copilot/model-1", presentationMode: "gui" },
      ],
      recentModels: [{ agentKind: "opencode", modelId: "openai/model-1", presentationMode: "gui" }],
    });

    render(
      <ProviderModelMenu
        providers={[makeSubProviderBackedProvider(), makeNamedProvider("claude", "Claude", 3)]}
        currentAgentKind="opencode"
        currentModel="github-copilot/model-2"
        presentationMode="gui"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const assertShortcutRailOrder = async (modelLabel: string, subProviderLabel: string) => {
      let row: Element | null | undefined;
      await waitFor(() => {
        row = screen
          .getAllByText(modelLabel)
          .map((element) => element.closest('[role="option"]'))
          .find((option) => option?.textContent?.includes(subProviderLabel));
        expect(row).not.toBeUndefined();
      });
      expect(row).not.toBeNull();
      const label = within(row as HTMLElement).getByText(subProviderLabel);
      const providerIcon = (row as HTMLElement).querySelector(".poracode-provider-icon");
      expect(providerIcon).not.toBeNull();
      expect((providerIcon as Element).compareDocumentPosition(label)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    };

    await assertShortcutRailOrder("Copilot Model 1", "Copilot");
    await assertShortcutRailOrder("OpenAI Model 1", "OpenAI");
  });

  it("lets a long sub-provider label truncate before the model name", async () => {
    const baseProvider = makeSubProviderBackedProvider();
    const longSubProvider = {
      ...baseProvider,
      capabilities: {
        ...baseProvider.capabilities,
        subProviders: [
          { id: "github-copilot", label: "An Extremely Long Sub-Provider Display Name" },
          { id: "openai", label: "OpenAI" },
        ],
      },
    };
    useSharedSettings.setState({
      favoriteModels: [
        { agentKind: "opencode", modelId: "github-copilot/model-1", presentationMode: "gui" },
      ],
    });

    render(
      <ProviderModelMenu
        providers={[longSubProvider, makeNamedProvider("claude", "Claude", 3)]}
        currentAgentKind="opencode"
        currentModel="github-copilot/model-2"
        presentationMode="gui"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    let row: Element | null | undefined;
    await waitFor(() => {
      row = screen
        .getAllByText("Copilot Model 1")
        .map((element) => element.closest('[role="option"]'))
        .find((option) => option?.textContent?.includes("An Extremely Long Sub-Provider"));
      expect(row).not.toBeUndefined();
    });
    expect(row).not.toBeNull();

    const modelName = within(row as HTMLElement).getByText("Copilot Model 1");
    const subProviderLabel = within(row as HTMLElement).getByText(
      "An Extremely Long Sub-Provider Display Name",
    );

    // The model name owns the flexible space, so it only truncates once the
    // sub-provider rail has fully shrunk. The rail is additionally width-capped
    // so the model always keeps the majority of the row.
    expect(modelName.parentElement?.className).toContain("flex-1");
    expect(subProviderLabel.className).toContain("max-w-[45%]");
    expect(subProviderLabel.className).not.toContain("shrink-0");
    expect(subProviderLabel.className).toContain("min-w-0");
    expect(subProviderLabel.className).toContain("truncate");
  });

  it("keeps shortcut favorites and recents scoped to the current presentation mode", async () => {
    useSharedSettings.setState({
      favoriteModels: [
        { agentKind: "codex", modelId: "gui-fav", presentationMode: "gui" },
        { agentKind: "codex", modelId: "terminal-fav", presentationMode: "terminal" },
      ],
      recentModels: [
        { agentKind: "codex", modelId: "gui-recent", presentationMode: "gui" },
        { agentKind: "codex", modelId: "terminal-recent", presentationMode: "terminal" },
      ],
    });

    render(
      <ProviderModelMenu
        providers={[
          makeNamedProvider("codex", "Codex", 1),
          makeNamedProvider("claude", "Claude", 1),
        ]}
        currentAgentKind="codex"
        currentModel="model-1"
        presentationMode="gui"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).getByText("Gui Fav")).toBeInTheDocument();
    expect(within(listbox).getByText("Gui Recent")).toBeInTheDocument();
    expect(within(listbox).queryByText("Terminal Fav")).not.toBeInTheDocument();
    expect(within(listbox).queryByText("Terminal Recent")).not.toBeInTheDocument();
  });

  it("keeps hidden models out of the favorites and recents sections", async () => {
    useSharedSettings.setState({
      favoriteModels: [{ agentKind: "codex", modelId: "model-2", presentationMode: "gui" }],
      recentModels: [
        { agentKind: "codex", modelId: "model-4[1m]", presentationMode: "gui" },
        { agentKind: "codex", modelId: "model-3", presentationMode: "gui" },
      ],
      hiddenModels: { codex: ["model-2", "model-4"] },
    });

    // Callers strip hidden models from the capabilities they pass in, so the
    // visible catalog only carries model-1 and model-3.
    const codex = makeNamedProvider("codex", "Codex", 3);
    codex.capabilities.models = codex.capabilities.models.filter((m) => m.id !== "model-2");

    render(
      <ProviderModelMenu
        providers={[codex, makeNamedProvider("claude", "Claude", 1)]}
        currentAgentKind="codex"
        currentModel="model-1"
        presentationMode="gui"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).getByText("Recent")).toBeInTheDocument();
    expect(within(listbox).getAllByText("Model 3").length).toBeGreaterThan(0);
    expect(within(listbox).queryAllByText("Favorites")).toHaveLength(0);
    expect(within(listbox).queryAllByText("Model 2")).toHaveLength(0);
    expect(within(listbox).queryAllByText(/Model 4/u)).toHaveLength(0);
  });

  it("does not duplicate favorites into a separate section when only one provider is visible", async () => {
    useSharedSettings.setState({
      favoriteModels: [{ agentKind: "codex", modelId: "model-2", presentationMode: "gui" }],
      recentModels: [],
    });

    render(
      <ProviderModelMenu
        providers={[makeProvider(3)]}
        currentAgentKind="codex"
        currentModel="model-1"
        presentationMode="gui"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).queryByText("Favorites")).not.toBeInTheDocument();
    const optionLabels = within(listbox)
      .getAllByRole("option")
      .map((o) => o.textContent?.trim());
    expect(optionLabels[0]).toContain("Model 2");
  });

  it("hoists the selected favorite to the top of the single-provider list when reopened", async () => {
    useSharedSettings.setState({
      favoriteModels: [{ agentKind: "codex", modelId: "model-500", presentationMode: "gui" }],
      recentModels: [],
    });

    render(
      <ProviderModelMenu
        providers={[makeProvider(500)]}
        currentAgentKind="codex"
        currentModel="model-500"
        presentationMode="gui"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).queryByText("Favorites")).not.toBeInTheDocument();
    expect(await within(listbox).findByText("Model 500")).toBeInTheDocument();
    await waitFor(() => expect(listbox.scrollTop).toBe(0));
  });

  it("keeps the scrollbar hidden for short lists too", async () => {
    render(
      <ProviderModelMenu
        providers={[makeProvider(3)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    expect(await screen.findByRole("listbox", { name: "Models" })).toHaveClass("no-scrollbar");
  });

  it("shows the selected model sub-provider in the trigger", () => {
    render(
      <ProviderModelMenu
        providers={[
          {
            kind: "opencode",
            label: "OpenCode",
            capabilities: {
              models: [{ id: "opencode/big-pickle", label: "Big Pickle" }],
              subProviders: [{ id: "opencode", label: "OpenCode" }],
              efforts: [],
              modelEfforts: {},
              modes: ["agent"],
              approvalPolicies: [],
              sandboxModes: [],
              supportsResume: true,
              supportsDirectInput: true,
              liveInputMode: "terminal",
              presentationMode: "terminal",
              settingDefs: [],
            },
          },
        ]}
        currentAgentKind="opencode"
        currentModel="opencode/big-pickle"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Select model" });
    expect(within(trigger).getByText("Big Pickle")).toBeInTheDocument();
    expect(within(trigger).getByText("OpenCode")).toBeInTheDocument();
  });

  it("omits a selected model group that repeats the model label", () => {
    const provider = makeNamedProvider("example", "Example", 1);
    provider.capabilities.subProviders = [{ id: "family", label: " model 1 " }];
    provider.capabilities.modelSubProvider = { "model-1": "family" };

    render(
      <ProviderModelMenu
        providers={[provider]}
        currentAgentKind="example"
        currentModel="model-1"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Select model" });
    expect(within(trigger).getByText("Model 1")).toBeInTheDocument();
    expect(within(trigger).getAllByText(/^model 1$/i)).toHaveLength(1);
  });

  it("shows Cursor base model rows without embedding speed or context controls", async () => {
    render(
      <ProviderModelMenu
        providers={[makeCursorProvider()]}
        currentAgentKind="cursor"
        currentModel="gpt-5.5"
        lockedAgentKind="cursor"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Select model" });
    expect(within(trigger).getByText("GPT-5.5")).toBeInTheDocument();

    fireEvent.click(trigger);

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).getByText("GPT-5.5")).toBeInTheDocument();
    expect(screen.queryByText("Speed")).not.toBeInTheDocument();
    expect(screen.queryByText("Context")).not.toBeInTheDocument();
  });

  it("shows only the Cursor ACP base model name in the trigger", () => {
    render(
      <ProviderModelMenu
        providers={[
          {
            kind: "cursor",
            label: "Cursor",
            capabilities: {
              models: [
                {
                  id: "gpt-5.5[context=272k,reasoning=medium,fast=false]",
                  label: "GPT-5.5 · 272K · Medium",
                },
              ],
              efforts: [],
              modelEfforts: {
                "gpt-5.5[context=272k,reasoning=medium,fast=false]": [],
              },
              modes: ["agent"],
              approvalPolicies: [],
              sandboxModes: [],
              supportsResume: true,
              supportsDirectInput: true,
              liveInputMode: "terminal",
              presentationMode: "terminal",
              settingDefs: [],
            },
          },
        ]}
        currentAgentKind="cursor"
        currentModel="gpt-5.5[context=272k,reasoning=medium,fast=false]"
        lockedAgentKind="cursor"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Select model" });
    expect(within(trigger).getByText("GPT-5.5")).toBeInTheDocument();
    expect(within(trigger).queryByText("272K")).not.toBeInTheDocument();
    expect(within(trigger).queryByText("Medium")).not.toBeInTheDocument();
  });

  it("does not mute Effort or Fast on Cursor ACP model rows", async () => {
    render(
      <ProviderModelMenu
        providers={[
          {
            kind: "cursor",
            label: "Cursor",
            capabilities: {
              models: [
                {
                  id: "gpt-5.5[context=272k,reasoning=medium,fast=false]",
                  label: "GPT-5.5 · 272K · Medium",
                },
                {
                  id: "composer-2.5[fast=true]",
                  label: "Composer 2.5 · Fast",
                },
              ],
              efforts: ["low", "medium", "high"],
              modelEfforts: {
                "gpt-5.5[context=272k,reasoning=medium,fast=false]": ["low", "medium", "high"],
              },
              fastModels: ["composer-2.5[fast=true]"],
              modes: ["agent"],
              approvalPolicies: [],
              sandboxModes: [],
              supportsResume: true,
              supportsDirectInput: true,
              liveInputMode: "server",
              presentationMode: "gui",
              settingDefs: [],
            },
          },
        ]}
        currentAgentKind="cursor"
        currentModel="gpt-5.5[context=272k,reasoning=medium,fast=false]"
        lockedAgentKind="cursor"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox", { name: "Models" });
    const gpt = within(listbox).getByRole("option", { name: /GPT-5\.5/ });
    const composer = within(listbox).getByRole("option", { name: /Composer 2\.5/ });
    expect(within(gpt).getByText("GPT-5.5")).toBeInTheDocument();
    expect(within(gpt).getByText("· 272K")).toBeInTheDocument();
    expect(within(gpt).queryByText(/Medium/)).not.toBeInTheDocument();
    expect(within(composer).getByText("Composer 2.5")).toBeInTheDocument();
    expect(within(composer).queryByText(/^· Fast$/)).not.toBeInTheDocument();
  });

  it("uses Cursor base model rows even when other providers are present", async () => {
    render(
      <ProviderModelMenu
        providers={[makeNamedProvider("codex", "Codex", 2), makeCursorProvider()]}
        currentAgentKind="cursor"
        currentModel="composer-2"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).getByText("Composer 2")).toBeInTheDocument();
  });

  it("normalizes old Cursor variant current models without injecting extra rows", async () => {
    render(
      <ProviderModelMenu
        providers={[makeCursorProvider()]}
        currentAgentKind="cursor"
        currentModel="gpt-5.1-codex-xhigh"
        lockedAgentKind="cursor"
        onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Select model" });
    expect(within(trigger).getByText("Codex 5.1 Max")).toBeInTheDocument();

    fireEvent.click(trigger);

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).getByText("Codex 5.1 Max")).toBeInTheDocument();
    expect(within(listbox).queryByText("Gpt 5.1 Codex Xhigh")).not.toBeInTheDocument();
    expect(within(listbox).queryByText("Gpt 5.1 Codex Max Xhigh")).not.toBeInTheDocument();
    expect(within(listbox).queryByText("Codex 5.1 Extra High")).not.toBeInTheDocument();
  });
});

it("renders provider prices in the muted right rail on the same row", async () => {
  registerModelDescriptionFormatter("pricing-fixture", () => ({
    hint: "$1 / $2 · 1M",
    explanation: { id: "fixture-pricing-units", message: "Input / output rates" },
  }));
  const provider = makeNamedProvider("pricing-fixture", "Fixture", 1);
  provider.capabilities.models[0]!.description = "provider pricing data";
  render(
    <ProviderModelMenu
      providers={[provider]}
      currentAgentKind="pricing-fixture"
      currentModel="model-1"
      onChange={vi.fn<(next: { agentKind: string; model: string }) => void>()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const row = await screen.findByRole("option", { name: /Model 1/ });
  // Price and model share a horizontal row; the price occupies its right rail.
  const price = within(row).getByText("$1 / $2 · 1M");
  expect(price).toHaveClass("text-muted/70");
  expect(within(row).queryByText("· $1 / $2 · 1M")).not.toBeInTheDocument();
  expect(price.parentElement).toBe(within(row).getByText("Model 1").parentElement);
  expect(price).toHaveClass("ml-auto", "truncate");
  expect(price.parentElement).toHaveClass("items-center");
  expect(price.parentElement).not.toHaveClass("flex-col");
  expect(row).toHaveStyle({ height: "28px" });
});

it("emits a family intent for the projected family row and an exact intent for an exact favorite", async () => {
  const onChange =
    vi.fn<(next: { agentKind: string; model: string; selectionIntent?: string }) => void>();
  const provider = makeProvider(0);
  provider.capabilities.models = [
    { id: "pair-a-x", label: "Fusion (Alpha + X)" },
    { id: "pair-a-x-fast", label: "Fusion (Alpha + X Fast)" },
  ];
  provider.capabilities.modelFamilies = [
    {
      model: "pair-a-x",
      label: "Fusion",
      selectors: [
        {
          id: "lead",
          labelKey: "modelSelection.lead",
          options: [{ id: "alpha", label: "Alpha" }],
        },
        {
          id: "sidekick",
          labelKey: "modelSelection.sidekick",
          options: [{ id: "x", label: "X" }],
        },
      ],
      bindings: { effort: "model", fast: "model" },
      members: [
        {
          model: "pair-a-x",
          selections: { lead: "alpha", sidekick: "x" },
          effort: "low",
          fast: false,
        },
        {
          model: "pair-a-x-fast",
          selections: { lead: "alpha", sidekick: "x" },
          effort: "low",
          fast: true,
        },
      ],
    },
  ];
  // An exact favorite of the representative persists against the member UID.
  useSharedSettings.setState({
    favoriteModels: [{ agentKind: "codex", modelId: "pair-a-x", presentationMode: "terminal" }],
  });

  const { unmount } = render(
    <ProviderModelMenu
      providers={[provider]}
      currentAgentKind="codex"
      currentModel="pair-a-x-fast"
      onChange={onChange}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  // The projected family row stands in for both members; clicking it while a
  // sibling is selected retains the current member through the family intent.
  // Target the projected family row by its list item id (the exact favorite
  // of the representative renders beside it as `model-exact:…`).
  await screen.findAllByText("Fusion");
  const familyOption = screen
    .getAllByRole("option")
    .find((option) => option.id.endsWith("model:codex:pair-a-x"));
  expect(familyOption).toBeDefined();
  fireEvent.click(familyOption!);
  await waitFor(() => expect(screen.queryByRole("combobox")).not.toBeInTheDocument());
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  await waitFor(() => {
    expect(onChange).toHaveBeenCalledWith({
      agentKind: "codex",
      model: "pair-a-x",
      selectionIntent: "family",
    });
  });

  onChange.mockClear();
  unmount();
  const second = render(
    <ProviderModelMenu
      providers={[provider]}
      currentAgentKind="codex"
      currentModel="pair-a-x-fast"
      onChange={onChange}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  // The exact favorite row of the representative keeps the exact UID and
  // selects it outright — never collapsing into the family no-op.
  const exactOption = screen
    .getAllByRole("option")
    .find((option) => option.id.endsWith("model-exact:codex:pair-a-x"));
  expect(exactOption).toBeDefined();
  fireEvent.click(exactOption!);
  await waitFor(() => {
    expect(onChange).toHaveBeenCalledWith({
      agentKind: "codex",
      model: "pair-a-x",
      selectionIntent: "exact",
    });
  });
  second.unmount();
});

it("limits an existing crew picker to crew presets", async () => {
  render(
    <ProviderModelMenu
      providers={[makeNamedProvider("codex", "Codex", 1)]}
      currentAgentKind="codex"
      currentModel="model-1"
      onChange={() => {}}
      crewSection={{
        onlyCrews: true,
        canCreate: false,
        onSelect: () => {},
        entries: [
          {
            crewId: "crew-review",
            name: "Review board",
            leadLabel: "Model 1",
            leadKind: "codex",
            helperKinds: [],
            details: "Review board",
          },
        ],
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const list = await screen.findByRole("listbox");
  expect(within(list).getAllByRole("option")).toHaveLength(1);
  expect(within(list).getByRole("option", { name: /Review board/ })).toBeInTheDocument();
  expect(within(list).queryByText("New crew")).not.toBeInTheDocument();
});

it("places saved crews in Poracode and sends a crew choice", async () => {
  const onChange = vi.fn<(selection: { agentKind: string; model: string }) => void>();
  const onCrewSelect = vi.fn<(choice: { crewId: string } | { newCrew: true }) => void>();
  render(
    <ProviderModelMenu
      providers={[makeNamedProvider("codex", "Codex", 1)]}
      currentAgentKind="codex"
      currentModel="model-1"
      crewSection={{
        entries: [
          {
            crewId: "crew-review",
            name: "Review board",
            leadLabel: "Opus 5.5",
            leadKind: "claude",
            helperKinds: ["codex"],
            details: "Lead: Opus 5.5\nBuilder: GPT-5.5\nReviewer: GPT-5.5 Mini",
          },
        ],
        currentCrewId: "crew-review",
        canCreate: true,
        onSelect: onCrewSelect,
      }}
      onChange={onChange}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const listbox = await screen.findByRole("listbox");
  expect(within(listbox).getByText("Poracode")).toBeInTheDocument();
  expect(within(listbox).getByText("Review board")).toBeInTheDocument();
  expect(within(listbox).getByText("New crew")).toBeInTheDocument();
  expect(within(listbox).getByRole("option", { name: /Review board/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(
    within(listbox)
      .getAllByRole("option")
      .filter((option) => option.getAttribute("aria-selected") === "true"),
  ).toHaveLength(1);
  expect(within(listbox).getByRole("option", { name: /Review board/ })).toHaveTextContent(
    "Opus 5.5",
  );
  fireEvent.click(within(listbox).getByRole("option", { name: /Review board/ }));
  await waitFor(() => expect(onCrewSelect).toHaveBeenCalledWith({ crewId: "crew-review" }));
  expect(onChange).not.toHaveBeenCalled();
});

it("filters Crew names and hides New crew while searching", async () => {
  render(
    <ProviderModelMenu
      providers={[makeNamedProvider("codex", "Codex", 1)]}
      currentAgentKind="codex"
      currentModel="model-1"
      crewSection={{
        entries: [
          {
            crewId: "crew-review",
            name: "Review board",
            leadLabel: "Opus 5.5",
            leadKind: "claude",
            helperKinds: ["codex"],
            details: "Lead: Opus 5.5\nBuilder: GPT-5.5\nReviewer: GPT-5.5 Mini",
          },
          {
            crewId: "crew-night",
            name: "Night shift",
            leadLabel: "GPT-5.5",
            leadKind: "codex",
            helperKinds: ["codex"],
            details: "Lead: GPT-5.5\nBuilder: GPT-5.5 Mini",
          },
        ],
        canCreate: false,
        onSelect: vi.fn<(choice: { crewId: string } | { newCrew: true }) => void>(),
      }}
      onChange={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const search = await screen.findByRole("combobox");
  fireEvent.change(search, { target: { value: "night" } });
  await waitFor(() => expect(screen.getByText("Night shift")).toBeInTheDocument());
  expect(screen.queryByText("Review board")).not.toBeInTheDocument();
  expect(screen.queryByText("New crew")).not.toBeInTheDocument();
});

it("selects the current Crew with Enter", async () => {
  const onCrewSelect = vi.fn<(choice: { crewId: string } | { newCrew: true }) => void>();
  render(
    <ProviderModelMenu
      providers={[makeNamedProvider("codex", "Codex", 1)]}
      currentAgentKind="codex"
      currentModel="model-1"
      crewSection={{
        entries: [
          {
            crewId: "crew-review",
            name: "Review board",
            leadLabel: "Opus 5.5",
            leadKind: "claude",
            helperKinds: ["codex"],
            details: "Lead: Opus 5.5\nBuilder: GPT-5.5\nReviewer: GPT-5.5 Mini",
          },
          {
            crewId: "crew-night",
            name: "Night shift",
            leadLabel: "GPT-5.5",
            leadKind: "codex",
            helperKinds: ["codex"],
            details: "Lead: GPT-5.5\nBuilder: GPT-5.5 Mini",
          },
        ],
        currentCrewId: "crew-review",
        canCreate: false,
        onSelect: onCrewSelect,
      }}
      onChange={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const search = await screen.findByRole("combobox");
  fireEvent.keyDown(search, { key: "Enter" });
  await waitFor(() => {
    expect(onCrewSelect).toHaveBeenCalledWith({ crewId: "crew-review" });
  });
});

it("hides New crew when the lead cannot create one", async () => {
  render(
    <ProviderModelMenu
      providers={[makeNamedProvider("codex", "Codex", 1)]}
      currentAgentKind="codex"
      currentModel="model-1"
      crewSection={{
        entries: [],
        canCreate: false,
        onSelect: vi.fn<(choice: { crewId: string } | { newCrew: true }) => void>(),
      }}
      onChange={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const listbox = await screen.findByRole("listbox");
  expect(within(listbox).queryByText("New crew")).not.toBeInTheDocument();
  expect(within(listbox).queryByText("Poracode")).not.toBeInTheDocument();
});

it("stars a crew without selecting it, restores its favorite shortcut, and removes its recent shortcut", async () => {
  const crew = {
    id: "crew-shortcut",
    name: "Ship crew",
    policy: "crew-only" as const,
    lead: { agentKind: "codex", model: "model-1" },
    roles: [
      { id: "builder", label: "Builder", selection: { agentKind: "codex", model: "model-1" } },
    ],
    lastUsedAt: 123,
  };
  useSharedSettings.setState({ crews: [crew], favoriteModels: [], recentModels: [] });
  const onCrewSelect = vi.fn<(choice: { crewId: string } | { newCrew: true }) => void>();
  render(
    <ProviderModelMenu
      providers={[makeNamedProvider("codex", "Codex", 1)]}
      currentAgentKind="codex"
      currentModel="model-1"
      crewSection={{
        entries: [
          {
            crewId: crew.id,
            name: crew.name,
            leadLabel: "Lead",
            leadKind: "codex",
            helperKinds: [],
            details: "Lead",
          },
        ],
        currentCrewId: crew.id,
        canCreate: false,
        onSelect: onCrewSelect,
      }}
      onChange={() => {}}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Select model" });
  fireEvent.click(trigger);
  let listbox = await screen.findByRole("listbox");
  expect(within(listbox).getByText("Recent")).toBeInTheDocument();
  const recentRow = within(listbox).getAllByRole("option", { name: /Ship crew/ })[0]!;
  fireEvent.click(within(recentRow).getByRole("button", { name: "Remove from recent" }));
  await waitFor(() => expect(within(listbox).queryByText("Recent")).not.toBeInTheDocument());
  expect(useSharedSettings.getState().crews[0]).not.toHaveProperty("lastUsedAt");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
  const toggle = within(within(listbox).getByRole("option", { name: /Ship crew/ })).getByRole(
    "button",
    { name: "Add to favorites" },
  );
  act(() => toggle.focus());
  fireEvent.click(toggle);
  expect(toggle).toHaveFocus();
  expect(onCrewSelect).not.toHaveBeenCalled();
  expect(useSharedSettings.getState().crews[0]?.favorite).toBe(true);
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
  fireEvent.click(trigger);
  listbox = await screen.findByRole("listbox");
  expect(within(listbox).getByText("Favorites")).toBeInTheDocument();
  const options = within(listbox).getAllByRole("option", { name: /Ship crew/ });
  expect(options).toHaveLength(2);
  expect(listbox).toHaveAttribute("aria-activedescendant", options[0]!.id);
  fireEvent.click(options[0]!);
  await waitFor(() => expect(onCrewSelect).toHaveBeenCalledWith({ crewId: crew.id }));
});

describe("mobile fullscreen and search selection reliability", () => {
  it("opens full-screen by default on mobile and disables mobile autocorrect on search", async () => {
    layoutMock.compact = true;
    render(
      <ProviderModelMenu
        providers={[makeProvider(15)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox");
    expect(document.querySelector(".m-sheet")).toHaveAttribute("data-full-screen", "true");
    expect(listbox.className).toContain("flex-1");
    expect(listbox.style.height).toBe("");

    const searchInput = screen.getByRole("combobox");
    expect(searchInput).toHaveAttribute("autocomplete", "off");
    expect(searchInput).toHaveAttribute("autocorrect", "off");
    expect(searchInput).toHaveAttribute("autocapitalize", "none");
    expect(searchInput).toHaveAttribute("spellcheck", "false");
  });

  it("keeps search results anchored at the top match instead of jumping to the selected model", async () => {
    const onChange = vi.fn<(choice: unknown) => void>();
    render(
      <ProviderModelMenu
        providers={[makeProvider(60)]}
        currentAgentKind="codex"
        currentModel="model-50"
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox");
    // Initial browse centers the currently selected model (model-50).
    await waitFor(() => {
      expect(listbox.getAttribute("aria-activedescendant")).toContain("model-50");
      expect(listbox.scrollTop).toBeGreaterThan(0);
    });

    // Searching resets scroll to top and activates the first matching result.
    const searchInput = screen.getByRole("combobox");
    fireEvent.change(searchInput, { target: { value: "Model" } });
    await waitFor(() => {
      expect(listbox.scrollTop).toBe(0);
      expect(listbox.getAttribute("aria-activedescendant")).toContain("model-1");
    });

    // Pressing Enter selects the top search match, not the previously active model-50.
    fireEvent.keyDown(searchInput, { key: "Enter" });
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({
        agentKind: "codex",
        model: "model-1",
        selectionIntent: "exact",
      }),
    );
  });

  it("omits the invisible hover-only star button on unfavorited rows in the mobile drawer", async () => {
    layoutMock.compact = true;
    useSharedSettings.setState({
      favoriteModels: [{ agentKind: "codex", modelId: "model-1", presentationMode: "gui" }],
      recentModels: [],
      hiddenModels: {},
    });
    render(
      <ProviderModelMenu
        providers={[makeProvider(3)]}
        currentAgentKind="codex"
        currentModel="model-1"
        presentationMode="gui"
        onChange={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox");

    // Unfavorited rows have no invisible "Add to favorites" tap trap on touch devices.
    const unfavoritedRow = within(listbox).getByRole("option", { name: "Model 2" });
    expect(
      within(unfavoritedRow).queryByRole("button", { name: "Add to favorites" }),
    ).not.toBeInTheDocument();

    // Favorited rows keep their visible filled star button.
    const favoritedRow = within(listbox).getAllByRole("option", { name: "Model 1" })[0]!;
    expect(
      within(favoritedRow).getByRole("button", { name: "Remove from favorites" }),
    ).toBeInTheDocument();
  });

  it("ignores a click that lands on a different row than pointerdown", async () => {
    const onChange = vi.fn<(choice: unknown) => void>();
    render(
      <ProviderModelMenu
        providers={[makeProvider(4)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox");
    const row2 = within(listbox).getByRole("option", { name: "Model 2" });
    const row3 = within(listbox).getByRole("option", { name: "Model 3" });

    // Simulate a row shift between pointerdown on Model 2 and click on Model 3.
    fireEvent.pointerDown(row2);
    fireEvent.click(row3);
    expect(onChange).not.toHaveBeenCalled();

    // A matching pointerdown + click on Model 3 selects Model 3 cleanly.
    fireEvent.pointerDown(row3);
    fireEvent.click(row3);
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({
        agentKind: "codex",
        model: "model-3",
        selectionIntent: "exact",
      }),
    );
  });

  it("clears the pointerdown row guard after pointercancel so a later tap selects normally", async () => {
    const onChange = vi.fn<(choice: unknown) => void>();
    render(
      <ProviderModelMenu
        providers={[makeProvider(4)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox");
    const row2 = within(listbox).getByRole("option", { name: "Model 2" });
    const row3 = within(listbox).getByRole("option", { name: "Model 3" });

    // A cancelled touch on Model 2 (for example, starting a scroll gesture)
    // must not poison a subsequent click on Model 3.
    fireEvent.pointerDown(row2);
    fireEvent.pointerCancel(window);
    fireEvent.click(row3);
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({
        agentKind: "codex",
        model: "model-3",
        selectionIntent: "exact",
      }),
    );
  });

  it("restores the selected model as active when search is cleared", async () => {
    render(
      <ProviderModelMenu
        providers={[makeProvider(60)]}
        currentAgentKind="codex"
        currentModel="model-50"
        onChange={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox");
    const searchInput = screen.getByRole("combobox");

    fireEvent.change(searchInput, { target: { value: "Model" } });
    await waitFor(() => {
      expect(listbox.scrollTop).toBe(0);
      expect(listbox.getAttribute("aria-activedescendant")).toContain("model-1");
    });

    fireEvent.change(searchInput, { target: { value: "" } });
    await waitFor(() => {
      expect(listbox.getAttribute("aria-activedescendant")).toContain("model-50");
      expect(listbox.scrollTop).toBeGreaterThan(0);
    });
  });

  it("adds keyboard lift to the mobile model list bottom scroll clearance", async () => {
    layoutMock.compact = true;
    const originalInnerHeight = window.innerHeight;
    const originalVisualViewport = window.visualViewport;
    const listeners = new Map<string, Set<EventListener>>();
    const mockViewport = {
      height: 800,
      offsetTop: 0,
      pageTop: 0,
      addEventListener: (type: string, listener: EventListener) => {
        const set = listeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      },
    };
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: mockViewport });
    try {
      render(
        <ProviderModelMenu
          providers={[makeProvider(10)]}
          currentAgentKind="codex"
          currentModel="model-1"
          onChange={() => {}}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Select model" }));
      const listbox = await screen.findByRole("listbox");
      const spacer = listbox.querySelector(".poracode-model-menu-bottom-spacer");
      const baseGap = Number(spacer?.getAttribute("data-scroll-end-gap") ?? "0");

      act(() => {
        mockViewport.height = 500;
        for (const listener of listeners.get("resize") ?? []) {
          listener(new Event("resize"));
        }
      });

      await waitFor(() => {
        const liftedGap = Number(spacer?.getAttribute("data-scroll-end-gap") ?? "0");
        expect(liftedGap).toBe(baseGap + 300);
      });
    } finally {
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
      Object.defineProperty(window, "visualViewport", {
        configurable: true,
        value: originalVisualViewport,
      });
    }
  });

  it("renders the formatted model label instead of raw id when the current draft model is in defaultHiddenModels", () => {
    const status: AgentStatus = {
      kind: "claude",
      label: "Claude Code",
      installed: true,
      authState: "authenticated",
      capabilities: {
        models: [
          { id: "claude-opus-5-5", label: "Opus 5.5" },
          { id: "claude-fable-5-1", label: "Fable 5.1" },
        ],
        defaultHiddenModels: ["claude-fable-5-1"],
        efforts: ["medium", "high"],
        modelEfforts: {},
        modes: ["agent"],
        approvalPolicies: [],
        sandboxModes: [],
        supportsResume: true,
        supportsDirectInput: true,
        supportsOneShot: true,
        liveInputMode: "server",
        presentationMode: "gui",
        presentationModes: ["gui"],
        mcpScope: { terminal: "launch", gui: "always" },
        settingDefs: [],
      },
      envKind: "windows",
    };

    const providers = buildProviderModelMenuProviders([status], {
      visibleModelSelection: {
        agentKind: "claude",
        model: "claude-fable-5-1",
        presentationMode: "gui",
      },
    });

    render(
      <ProviderModelMenu
        providers={providers}
        currentAgentKind="claude"
        currentModel="claude-fable-5-1"
        presentationMode="gui"
        onChange={() => {}}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Select model" });
    expect(trigger.textContent).toContain("Fable 5.1");
    expect(trigger.textContent).not.toContain("claude-fable-5-1");
  });
});

describe("desktop model menu scroll containment", () => {
  it("preserves scroll position across parent rerenders with 300 models", async () => {
    layoutMock.compact = false;
    const { rerender } = render(
      <ProviderModelMenu
        providers={[makeProvider(300)]}
        currentAgentKind="codex"
        currentModel="model-150"
        onChange={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));

    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(listbox).toHaveClass("no-scrollbar", "min-h-0", "max-h-72");
    const dialog = listbox.closest('[role="dialog"]');
    expect(dialog).toHaveClass("max-h-[inherit]");

    await waitFor(() => {
      expect(listbox.scrollTop).toBeGreaterThan(0);
    });

    const targetScrollTop = 260 * 28;
    fireEvent.scroll(listbox, { target: { scrollTop: targetScrollTop } });
    expect(await within(listbox).findByText("Model 265")).toBeInTheDocument();

    // Parent rerender allocates a fresh providers array/object. Scroll must not snap back to model-150.
    rerender(
      <ProviderModelMenu
        providers={[makeProvider(300)]}
        currentAgentKind="codex"
        currentModel="model-150"
        onChange={() => {}}
      />,
    );

    await waitFor(() => {
      expect(listbox.scrollTop).toBe(targetScrollTop);
    });
    expect(within(listbox).getByText("Model 265")).toBeInTheDocument();
  });

  it("keeps short 3-model lists visible inside the bounded popover", async () => {
    layoutMock.compact = false;
    render(
      <ProviderModelMenu
        providers={[makeProvider(3)]}
        currentAgentKind="codex"
        currentModel="model-1"
        onChange={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(listbox).toHaveClass("no-scrollbar", "min-h-0", "max-h-72");
    expect(within(listbox).getAllByRole("option")).toHaveLength(3);
  });
});
