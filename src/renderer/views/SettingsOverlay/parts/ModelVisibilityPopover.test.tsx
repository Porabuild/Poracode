import { fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import type { ProviderModelMenuProvider } from "@/renderer/components/common/ProviderModelMenu";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { ModelVisibilityPopover } from "./ModelVisibilityPopover";
import { ModelVisibilityDropdown } from "./SingleAgentSettings/parts/ModelVisibilityDropdown";

it("Hide all persists every exact family UID and Show all persists an explicit empty override", async () => {
  const provider: ProviderModelMenuProvider = {
    kind: "example",
    label: "Example",
    capabilities: {
      models: [
        { id: "pair-a", label: "A" },
        { id: "pair-b", label: "B" },
        { id: "solo", label: "Solo" },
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
          model: "pair-a",
          label: "Pair",
          bindings: { effort: "config", fast: "config" },
          selectors: [
            {
              id: "mate",
              labelKey: "modelSelection.sidekick",
              options: [
                { id: "a", label: "A" },
                { id: "b", label: "B" },
              ],
            },
          ],
          members: [
            { model: "pair-a", selections: { mate: "a" } },
            { model: "pair-b", selections: { mate: "b" } },
          ],
        },
      ],
    },
  };
  const onHiddenIdsChange = vi.fn<(visibilityKey: string, hiddenIds: string[]) => void>();
  renderWithI18n(
    <ModelVisibilityPopover
      providers={[provider]}
      hiddenIdsByKey={{ example: [] }}
      onHiddenIdsChange={onHiddenIdsChange}
      listAriaLabel="Models"
      summaryKind="visible"
      triggerAriaLabel="Model visibility"
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Model visibility" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Hide all" })).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Hide all" }));
  expect(onHiddenIdsChange).toHaveBeenLastCalledWith("example", ["pair-a", "pair-b", "solo"]);
  fireEvent.click(screen.getByRole("button", { name: "Show all" }));
  expect(onHiddenIdsChange).toHaveBeenLastCalledWith("example", []);
});

it("the unified profile selector preserves sibling-surface defaults when toggling one surface", async () => {
  useSharedSettings.setState({ hiddenModels: {} });
  const baseCaps = {
    efforts: [],
    modelEfforts: {},
    modes: [],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "terminal" as const,
    presentationMode: "terminal" as const,
    settingDefs: [],
  };
  const terminalSurface: ProviderModelMenuProvider = {
    kind: "acme",
    label: "Acme",
    presentationMode: "terminal",
    hiddenModelsKey: "acme",
    capabilities: {
      ...baseCaps,
      models: [
        { id: "shared-current", label: "Shared Current" },
        { id: "terminal-legacy", label: "Terminal Legacy" },
      ],
      defaultHiddenModels: ["terminal-legacy"],
    },
  };
  const chatSurface: ProviderModelMenuProvider = {
    kind: "acme",
    label: "Acme",
    presentationMode: "gui",
    hiddenModelsKey: "acme",
    capabilities: {
      ...baseCaps,
      liveInputMode: "server",
      presentationMode: "gui",
      models: [
        { id: "shared-current", label: "Shared Current" },
        { id: "chat-next", label: "Chat Next" },
      ],
      defaultHiddenModels: [],
    },
  };

  renderWithI18n(
    <ModelVisibilityDropdown
      agent={{
        kind: "acme",
        label: "Acme",
        installed: true,
        authState: "authenticated",
        capabilities: {
          ...terminalSurface.capabilities,
          presentationModes: ["terminal", "gui"],
          presentationCapabilities: { gui: chatSurface.capabilities },
        },
      }}
    />,
  );

  expect(screen.getByRole("button", { name: "Visible models" })).toHaveTextContent("2 / 3");
  fireEvent.click(screen.getByRole("button", { name: "Visible models" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Hide all" })).toBeInTheDocument());
  fireEvent.click(screen.getByRole("tab", { name: /Chat/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Acme · Chat" }));
  expect(useSharedSettings.getState().hiddenModels.acme?.toSorted()).toEqual([
    "chat-next",
    "shared-current",
    "terminal-legacy",
  ]);

  fireEvent.click(screen.getByRole("checkbox", { name: "Acme · Chat" }));
  expect(useSharedSettings.getState().hiddenModels.acme).toEqual(["terminal-legacy"]);
});

it("scopes Hide all and Show all to search matches without and with providerToggle", async () => {
  const baseCaps = {
    efforts: [],
    modelEfforts: {},
    modes: [],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "server" as const,
    presentationMode: "gui" as const,
    settingDefs: [],
  };
  const providers: ProviderModelMenuProvider[] = [
    {
      kind: "alpha",
      label: "Alpha",
      capabilities: {
        ...baseCaps,
        models: [
          { id: "alpha-pro", label: "Alpha Pro" },
          { id: "alpha-mini", label: "Alpha Mini" },
        ],
      },
    },
    {
      kind: "beta",
      label: "Beta",
      capabilities: {
        ...baseCaps,
        models: [
          { id: "beta-pro", label: "Beta Pro" },
          { id: "beta-mini", label: "Beta Mini" },
        ],
      },
    },
    {
      kind: "gamma",
      label: "Gamma",
      capabilities: {
        ...baseCaps,
        models: [{ id: "gamma-nano", label: "Gamma Nano" }],
      },
    },
  ];

  // Without providerToggle: only matching models change.
  const onHiddenIdsChange = vi.fn<(visibilityKey: string, hiddenIds: string[]) => void>();
  const { unmount } = renderWithI18n(
    <ModelVisibilityPopover
      providers={providers}
      hiddenIdsByKey={{ alpha: ["alpha-mini"], beta: [], gamma: ["gamma-nano"] }}
      onHiddenIdsChange={onHiddenIdsChange}
      listAriaLabel="Models"
      summaryKind="visible"
      triggerAriaLabel="Model visibility"
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Model visibility" }));
  const searchInput = await screen.findByRole("textbox", { name: "Search models" });
  fireEvent.change(searchInput, { target: { value: "pro" } });

  await waitFor(() => expect(screen.getByText("2 of 2 visible")).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Hide all" }));
  expect(onHiddenIdsChange).toHaveBeenCalledWith("alpha", ["alpha-mini", "alpha-pro"]);
  expect(onHiddenIdsChange).toHaveBeenCalledWith("beta", ["beta-pro"]);
  expect(onHiddenIdsChange).not.toHaveBeenCalledWith("gamma", expect.anything());

  onHiddenIdsChange.mockClear();
  fireEvent.change(searchInput, { target: { value: "no-match-xyz" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Show all" })).toBeDisabled());
  expect(screen.getByRole("button", { name: "Hide all" })).toBeDisabled();
  unmount();

  // With providerToggle: Show all re-checks matching unchecked providers only.
  const onCheckedChange = vi.fn<(kind: string, checked: boolean) => void>();
  const onHiddenWithToggle = vi.fn<(visibilityKey: string, hiddenIds: string[]) => void>();
  renderWithI18n(
    <ModelVisibilityPopover
      providers={providers}
      hiddenIdsByKey={{ alpha: ["alpha-pro"], beta: [], gamma: [] }}
      onHiddenIdsChange={onHiddenWithToggle}
      providerToggle={{ uncheckedKinds: ["alpha", "gamma"], onCheckedChange }}
      listAriaLabel="Models"
      summaryKind="usable"
      triggerAriaLabel="Model visibility"
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Model visibility" }));
  const toggleSearch = await screen.findByRole("textbox", { name: "Search models" });
  fireEvent.change(toggleSearch, { target: { value: "pro" } });

  await waitFor(() => expect(screen.getByText("1 of 2 usable")).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Show all" }));
  expect(onCheckedChange).toHaveBeenCalledExactlyOnceWith("alpha", true);
  expect(onHiddenWithToggle).toHaveBeenCalledWith("alpha", []);
  expect(onHiddenWithToggle).toHaveBeenCalledWith("beta", []);
  expect(onHiddenWithToggle).not.toHaveBeenCalledWith("gamma", expect.anything());

  onCheckedChange.mockClear();
  onHiddenWithToggle.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Hide all" }));
  expect(onCheckedChange).not.toHaveBeenCalled();
  expect(onHiddenWithToggle).toHaveBeenCalledWith("alpha", ["alpha-pro"]);
  expect(onHiddenWithToggle).toHaveBeenCalledWith("beta", ["beta-pro"]);
  expect(onHiddenWithToggle).not.toHaveBeenCalledWith("gamma", expect.anything());
});

it("scoped Show all on one surface in ModelVisibilityDropdown preserves sibling defaultHiddenModels", async () => {
  useSharedSettings.setState({ hiddenModels: {} });
  const baseCaps = {
    efforts: [],
    modelEfforts: {},
    modes: [],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "terminal" as const,
    presentationMode: "terminal" as const,
    settingDefs: [],
  };
  renderWithI18n(
    <ModelVisibilityDropdown
      agent={{
        kind: "acme",
        label: "Acme",
        installed: true,
        authState: "authenticated",
        capabilities: {
          ...baseCaps,
          presentationModes: ["terminal", "gui"],
          models: [
            { id: "shared-current", label: "Shared Current" },
            { id: "terminal-legacy", label: "Terminal Legacy" },
          ],
          defaultHiddenModels: ["terminal-legacy"],
          presentationCapabilities: {
            gui: {
              ...baseCaps,
              liveInputMode: "server",
              presentationMode: "gui",
              models: [
                { id: "shared-current", label: "Shared Current" },
                { id: "chat-next", label: "Chat Next" },
              ],
              defaultHiddenModels: ["chat-next"],
            },
          },
        },
      }}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Visible models" }));
  await waitFor(() => expect(screen.getByRole("tab", { name: /Chat/ })).toBeInTheDocument());
  fireEvent.click(screen.getByRole("tab", { name: /Chat/ }));
  fireEvent.click(screen.getByRole("button", { name: "Show all" }));

  expect(useSharedSettings.getState().hiddenModels.acme).toEqual(["terminal-legacy"]);
});
