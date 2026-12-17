import { useState } from "react";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import "@/renderer/tailwind.css";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { AgentsHeader, type AgentsViewTab } from "./AgentsHeader";

function AgentsHeaderHarness() {
  const [activeTab, setActiveTab] = useState<AgentsViewTab>("installed");
  return <AgentsHeader activeTab={activeTab} installedCount={8} onSelectTab={setActiveTab} />;
}

afterEach(() => {
  cleanup();
});

it("slides the tabs indicator across Installed and Registry without occluding sibling tabs", async () => {
  renderWithI18n(<AgentsHeaderHarness />);

  const installedTab = screen.getByRole("tab", { name: /Installed/ });
  const registryTab = screen.getByRole("tab", { name: "Registry" });

  await waitFor(() => {
    const indicator = document.querySelector<HTMLElement>(".tabs__indicator");
    expect(indicator).not.toBeNull();
    expect(indicator?.getAttribute("data-animation-ready")).toBe("true");
  });

  const initialIndicator = document.querySelector<HTMLElement>(".tabs__indicator")!;
  const indicatorStyle = getComputedStyle(initialIndicator);
  expect(indicatorStyle.pointerEvents).toBe("none");
  expect(indicatorStyle.transitionDuration).toBe("0.25s");

  fireEvent.click(registryTab);

  // During the 250ms FLIP glide, the indicator sits over Installed's box; it must not steal hits.
  const installedRect = installedTab.getBoundingClientRect();
  const hitDuringGlide = document.elementFromPoint(
    installedRect.left + installedRect.width / 2,
    installedRect.top + installedRect.height / 2,
  );
  expect(hitDuringGlide).not.toBeNull();
  expect(installedTab.contains(hitDuringGlide)).toBe(true);

  await waitFor(() => {
    const indicator = registryTab.querySelector<HTMLElement>(".tabs__indicator");
    expect(indicator).not.toBeNull();
    const indRect = indicator!.getBoundingClientRect();
    const regRect = registryTab.getBoundingClientRect();
    expect(Math.abs(indRect.left - regRect.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(indRect.width - regRect.width)).toBeLessThanOrEqual(1);
  });

  fireEvent.click(installedTab);

  await waitFor(() => {
    const indicator = installedTab.querySelector<HTMLElement>(".tabs__indicator");
    expect(indicator).not.toBeNull();
    const indRect = indicator!.getBoundingClientRect();
    const instRect = installedTab.getBoundingClientRect();
    expect(Math.abs(indRect.left - instRect.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(indRect.width - instRect.width)).toBeLessThanOrEqual(1);
  });
});
