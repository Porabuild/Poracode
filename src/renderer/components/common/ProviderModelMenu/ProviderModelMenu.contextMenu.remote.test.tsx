import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { ProviderModelMenu, type ProviderModelMenuProvider } from "./ProviderModelMenu";

const addHostHiddenModels = vi.hoisted(() => vi.fn<() => void>());

vi.mock("@/renderer/components/providers/settings/AgentSettingsHostContext", async (original) => ({
  ...(await original<object>()),
  addHostHiddenModels,
}));

const provider: ProviderModelMenuProvider = {
  kind: "agent",
  label: "agent",
  capabilities: {
    models: [1, 2].map((n) => ({ id: `m${n}`, label: `Model ${n}` })),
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

beforeEach(() => {
  addHostHiddenModels.mockReset();
  useSharedSettings.setState({ favoriteModels: [], recentModels: [], hiddenModels: {} });
});

async function hideModel2(machineKey?: string) {
  render(
    <ProviderModelMenu
      providers={[provider]}
      currentAgentKind="agent"
      currentModel="m1"
      presentationMode="terminal"
      {...(machineKey ? { machineKey } : {})}
      onChange={vi.fn<() => void>()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const list = await screen.findByRole("listbox", { name: "Models" });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
  fireEvent.contextMenu(within(list).getByRole("option", { name: /Model 2/ }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Hide model" }));
}

it("routes Hide to the paired host that owns a remote machine's settings", async () => {
  await hideModel2("remote:desktop-1");
  await waitFor(() =>
    expect(addHostHiddenModels).toHaveBeenCalledWith("desktop-1", "agent", ["m2"], []),
  );
});

it("routes Hide to the local store for a local machine", async () => {
  await hideModel2("local");
  await waitFor(() =>
    expect(addHostHiddenModels).toHaveBeenCalledWith(undefined, "agent", ["m2"], []),
  );
});
