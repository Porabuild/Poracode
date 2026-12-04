import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { ProviderModelMenu, type ProviderModelMenuProvider } from "./ProviderModelMenu";

function makeProvider(
  kind: string,
  label: string,
  models: Array<{ id: string; label: string }>,
): ProviderModelMenuProvider {
  return {
    kind,
    label,
    capabilities: {
      models,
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

function makeLargeProviders(): ProviderModelMenuProvider[] {
  return [
    makeProvider(
      "codex",
      "Codex",
      Array.from({ length: 45 }, (_, index) => ({
        id: `codex-model-${index + 1}`,
        label: `Codex Model ${index + 1}`,
      })),
    ),
    makeProvider("claude", "Claude", [
      { id: "sonnet-5.5", label: "Sonnet 5.5" },
      { id: "opus-5.5", label: "Opus 5.5" },
    ]),
  ];
}

async function useViewport(width: number, height: number) {
  const { page } = (await import("vitest/browser")) as unknown as {
    page: { viewport: (width: number, height: number) => Promise<void> };
  };
  await page.viewport(width, height);
}

beforeEach(() => {
  document.documentElement.classList.add("dark");
  document.documentElement.setAttribute("data-theme", "dark");
  document.documentElement.setAttribute("data-compact-layout", "");
  document.documentElement.setAttribute("data-mobile-platform", "ios");
  document.documentElement.setAttribute("data-mobile-standalone", "");
  (window as unknown as { poracode?: unknown }).poracode = { appVersion: "remote" };
  useSharedSettings.setState({
    favoriteModels: [],
    recentModels: [],
    hiddenModels: {},
    providerConfigs: {},
    providerModelPreferences: {},
  });
});

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove("dark");
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-compact-layout");
  document.documentElement.removeAttribute("data-mobile-platform");
  document.documentElement.removeAttribute("data-mobile-standalone");
  delete (window as unknown as { poracode?: unknown }).poracode;
});

it("opens full-screen by default in the mobile PWA layout and expands the model list to fill the sheet", async () => {
  await useViewport(390, 844);
  render(
    <ProviderModelMenu
      providers={makeLargeProviders()}
      currentAgentKind="codex"
      currentModel="codex-model-1"
      presentationMode="gui"
      onChange={() => {}}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const listbox = await screen.findByRole("listbox", { name: "Models" });
  const sheet = document.querySelector(".m-sheet");
  expect(sheet).toHaveAttribute("data-full-screen", "true");

  await waitFor(() => {
    expect(sheet!.getBoundingClientRect().height).toBeGreaterThanOrEqual(800);
    expect(listbox.getBoundingClientRect().height).toBeGreaterThanOrEqual(650);
  });
});

it("keeps search anchored at the top match and selects the tapped model even near the row's right edge", async () => {
  await useViewport(390, 844);
  const onChange = vi.fn<(choice: unknown) => void>();
  render(
    <ProviderModelMenu
      providers={makeLargeProviders()}
      currentAgentKind="codex"
      currentModel="codex-model-40"
      presentationMode="gui"
      onChange={onChange}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const listbox = await screen.findByRole("listbox", { name: "Models" });

  // Browsing initially scrolls down to center codex-model-40.
  await waitFor(() => expect(listbox.scrollTop).toBeGreaterThan(200));

  // Searching jumps cleanly to the top of results instead of recentering codex-model-40.
  const searchInput = screen.getByRole("combobox");
  fireEvent.change(searchInput, { target: { value: "Codex Model" } });
  await waitFor(() => {
    expect(listbox.scrollTop).toBe(0);
    expect(within(listbox).getByRole("option", { name: /Codex Model 1$/ })).toBeInTheDocument();
  });

  // Clicking near the right edge of an unfavorited row selects it rather than
  // hitting an invisible hover-only star button.
  const firstResult = within(listbox).getByRole("option", { name: /Codex Model 1$/ });
  await waitFor(() => {
    const rect = firstResult.getBoundingClientRect();
    const targetAtRightEdge = document.elementFromPoint(
      rect.right - 12,
      rect.top + rect.height / 2,
    );
    expect(targetAtRightEdge).not.toBeNull();
    expect(targetAtRightEdge?.closest("button")).toBeNull();
  });

  fireEvent.pointerDown(firstResult);
  fireEvent.click(firstResult);
  await waitFor(() =>
    expect(onChange).toHaveBeenCalledWith({
      agentKind: "codex",
      model: "codex-model-1",
      selectionIntent: "exact",
    }),
  );
});
