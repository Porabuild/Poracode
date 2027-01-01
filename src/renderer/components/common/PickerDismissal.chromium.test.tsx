import { cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { browserInput } from "@/renderer/testUtils/browserInput";
import { OptionMenu } from "./OptionMenu";
import { EffortContextMenu } from "./EffortContextMenu/EffortContextMenu";

afterEach(cleanup);

it("tabs once per trigger and dismisses New crew and Effort from a focused option", async () => {
  const { userEvent } = await browserInput();
  const change = vi.fn<(key: string) => void>();
  render(
    <>
      <button type="button">Before</button>
      <OptionMenu
        placeholder="New crew"
        value=""
        options={[
          { id: "pair", label: "Lead + Sidekick", description: "Two roles" },
          { id: "team", label: "Team", description: "Three roles" },
        ]}
        onChange={change}
      />
      <EffortContextMenu
        efforts={[
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ]}
        effortValue="low"
        onEffortChange={change}
        contextSizes={[]}
        hideLabelOnWrap
      />
      <button type="button">After</button>
    </>,
  );
  screen.getByRole("button", { name: "Before" }).focus();
  for (const name of ["New crew", "Effort and context"]) {
    const trigger = screen.getByRole("button", { name });
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(trigger);
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("dialog", { name });
    await userEvent.keyboard("{Tab}{Shift>}{Tab}{/Shift}{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  }
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "After" }));
  expect(change).not.toHaveBeenCalled();
});

it("shows keyboard focus on compact actions and leaves disabled sheet rows unchanged", async () => {
  const { page, userEvent } = await browserInput();
  const { MobileCircleButton } = await import("../mobileComposer/MobileCircleButton");
  document.documentElement.setAttribute("data-compact-layout", "");
  document.documentElement.setAttribute("data-keyboard-navigation", "");
  try {
    render(
      <>
        <button type="button">Before</button>
        <MobileCircleButton aria-label="Search" />
        <button type="button" className="m-sheet-action" disabled>
          Disabled
        </button>
      </>,
    );
    screen.getByText("Before").focus();
    await userEvent.keyboard("{Tab}");
    const search = screen.getByRole("button", { name: "Search" });
    expect(document.activeElement).toBe(search);
    expect(getComputedStyle(search).outlineStyle).toBe("solid");
    const row = screen.getByText("Disabled");
    const background = getComputedStyle(row).backgroundColor;
    await page.elementLocator(row).hover();
    expect(getComputedStyle(row).backgroundColor).toBe(background);
  } finally {
    document.documentElement.removeAttribute("data-compact-layout");
    document.documentElement.removeAttribute("data-keyboard-navigation");
  }
});

it("uses the row hover color on compact headers and leaves pending buttons unchanged", async () => {
  const { page } = await browserInput();
  const { MobileCircleButton } = await import("../mobileComposer/MobileCircleButton");
  document.documentElement.setAttribute("data-compact-layout", "");
  try {
    const view = render(
      <div>
        <MobileCircleButton aria-label="Header" surface="header" />
        <MobileCircleButton aria-label="Pending" aria-disabled="true" />
        <MobileCircleButton aria-label="Pending header" surface="header" aria-disabled="true" />
      </div>,
    );
    view.container.style.setProperty("--row-hover", "rgb(21, 43, 65)");
    view.container.style.setProperty("--m-glass-surface", "rgb(105, 107, 109)");
    const header = screen.getByRole("button", { name: "Header" });
    await page.elementLocator(header).hover();
    await waitFor(() => expect(getComputedStyle(header).backgroundColor).toBe("rgb(21, 43, 65)"));
    for (const name of ["Pending", "Pending header"]) {
      const button = screen.getByRole("button", { name });
      const before = getComputedStyle(button).backgroundColor;
      await page.elementLocator(button).hover();
      await Promise.all(button.getAnimations().map((animation) => animation.finished));
      expect(getComputedStyle(button).backgroundColor).toBe(before);
    }
  } finally {
    document.documentElement.removeAttribute("data-compact-layout");
  }
});

it("cancels a keyboard reorder with Escape before dismissing the model picker", async () => {
  const { page, userEvent } = await browserInput();
  const { ProviderModelMenu } = await import("./ProviderModelMenu/ProviderModelMenu");
  const { useSharedSettings } = await import("@/renderer/state/sharedSettingsStore");
  const previous = useSharedSettings.getState().favoriteModels;
  const models = [
    { id: "m1", label: "First" },
    { id: "m2", label: "Second" },
  ];
  const favorites = models.map(({ id }) => ({
    agentKind: "agent",
    modelId: id,
    presentationMode: "gui" as const,
  }));
  useSharedSettings.setState({ favoriteModels: favorites });
  try {
    await page.viewport(1024, 600);
    render(
      <ProviderModelMenu
        providers={[
          {
            kind: "agent",
            label: "Agent",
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
          },
        ]}
        currentAgentKind="agent"
        currentModel="m1"
        presentationMode="gui"
        onChange={() => {}}
      />,
    );
    await page.getByRole("button", { name: "Select model" }).click();
    const search = await screen.findByRole("combobox");
    await waitFor(() => expect(document.activeElement).toBe(search));
    const handle = screen.getByRole("button", { name: "Reorder First" });
    handle.focus();
    await userEvent.keyboard("[Space]");
    await waitFor(() => expect(handle.getAttribute("aria-grabbed")).toBe("true"));
    await userEvent.keyboard("{ArrowDown}{Escape}");
    await waitFor(() => expect(handle.getAttribute("aria-grabbed")).toBe("false"));
    expect(screen.getByRole("listbox").contains(handle)).toBe(true);
    expect(useSharedSettings.getState().favoriteModels).toEqual(favorites);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  } finally {
    useSharedSettings.setState({ favoriteModels: previous });
  }
});
