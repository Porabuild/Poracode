import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { ProviderModelMenu, type ProviderModelMenuProvider } from "./ProviderModelMenu";

function provider(kind: string): ProviderModelMenuProvider {
  return {
    kind,
    label: kind,
    capabilities: {
      models: [1, 2, 3].map((n) => ({ id: `m${n}`, label: `Model ${n}` })),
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

beforeEach(() =>
  useSharedSettings.setState({
    favoriteModels: [],
    recentModels: [],
    hiddenModels: {},
    providerConfigs: {},
    providerModelPreferences: {},
  }),
);

async function openMenu(currentModel = "m1") {
  render(
    <ProviderModelMenu
      providers={[provider("agent")]}
      currentAgentKind="agent"
      currentModel={currentModel}
      presentationMode="terminal"
      machineKey="local"
      onChange={vi.fn<() => void>()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const list = await screen.findByRole("listbox", { name: "Models" });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
  return list;
}

async function openRowMenu(list: HTMLElement, name: string) {
  fireEvent.contextMenu(within(list).getByRole("option", { name: new RegExp(name) }));
  return screen.findByRole("menu");
}

it("hides a model on the local host from its context menu and keeps the picker open", async () => {
  const list = await openMenu("m1");
  await openRowMenu(list, "Model 2");
  fireEvent.click(await screen.findByRole("menuitem", { name: "Hide model" }));
  await waitFor(() => expect(useSharedSettings.getState().hiddenModels).toEqual({ agent: ["m2"] }));
  expect(screen.getByRole("listbox", { name: "Models" })).toBeInTheDocument();
});

it("does not offer Hide on the current model", async () => {
  const list = await openMenu("m1");
  await openRowMenu(list, "Model 1");
  expect(screen.queryByRole("menuitem", { name: "Hide model" })).toBeNull();
  expect(screen.getByRole("menuitem", { name: "Add to favorites" })).toBeInTheDocument();
});

it("toggles favorite from the context menu", async () => {
  const list = await openMenu("m1");
  await openRowMenu(list, "Model 2");
  fireEvent.click(await screen.findByRole("menuitem", { name: "Add to favorites" }));
  await waitFor(() =>
    expect(useSharedSettings.getState().favoriteModels).toEqual([
      expect.objectContaining({ agentKind: "agent", modelId: "m2" }),
    ]),
  );
});

it("offers no Hide action when the picker does not know its host", async () => {
  render(
    <ProviderModelMenu
      providers={[provider("agent")]}
      currentAgentKind="agent"
      currentModel="m1"
      presentationMode="terminal"
      onChange={vi.fn<() => void>()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const list = await screen.findByRole("listbox", { name: "Models" });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
  await openRowMenu(list, "Model 2");
  expect(screen.queryByRole("menuitem", { name: "Hide model" })).toBeNull();
  expect(screen.getByRole("menuitem", { name: "Add to favorites" })).toBeInTheDocument();
});

it("keeps the provider's default-hidden models hidden when the first list is saved", async () => {
  const withDefaults = provider("agent");
  withDefaults.capabilities.defaultHiddenModels = ["legacy"];
  render(
    <ProviderModelMenu
      providers={[withDefaults]}
      currentAgentKind="agent"
      currentModel="m1"
      presentationMode="terminal"
      machineKey="local"
      onChange={vi.fn<() => void>()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const list = await screen.findByRole("listbox", { name: "Models" });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
  await openRowMenu(list, "Model 2");
  fireEvent.click(await screen.findByRole("menuitem", { name: "Hide model" }));
  await waitFor(() =>
    expect(useSharedSettings.getState().hiddenModels).toEqual({ agent: ["legacy", "m2"] }),
  );
});
