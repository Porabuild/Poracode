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
