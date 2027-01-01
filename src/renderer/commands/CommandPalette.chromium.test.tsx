import { cleanup, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { browserInput } from "@/renderer/testUtils/browserInput";
import { useCommandPaletteStore } from "./commandPaletteStore";
import { CommandPalette } from "./CommandPalette";

vi.mock("@/renderer/adaptiveLayout", () => ({
  useCompactLayout: () => true,
  isCompactLayoutViewport: () => true,
}));
vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => true,
  isDevApp: () => false,
  readBridge: () => ({ platform: "darwin" }),
}));
vi.mock("./registry", () => ({
  buildCommandRegistry: () => [],
  buildWhenContext: () => ({}),
}));

afterEach(() => {
  cleanup();
  useCommandPaletteStore.getState().close();
  document.documentElement.removeAttribute("data-compact-layout");
});

it("paints Search above Home on the first compact frame when already opened by shortcut", async () => {
  const { page, userEvent } = await browserInput();
  await page.viewport(390, 844);
  document.documentElement.setAttribute("data-compact-layout", "");
  // The keyboard command runs before the deferred palette module mounts.
  useCommandPaletteStore.getState().open();
  render(
    <>
      <div style={{ position: "fixed", inset: 0, zIndex: 60 }}>Home</div>
      <CommandPalette />
    </>,
  );
  const dialog = screen.getByRole("dialog", { name: "Search" });
  for (const selector of [".modal__backdrop", ".modal__container"]) {
    const style = getComputedStyle(dialog.closest(selector)!);
    expect(style.opacity).toBe("1");
    expect(style.animationName).toBe("none");
  }
  expect(dialog.contains(document.elementFromPoint(195, 422))).toBe(true);
  await userEvent.keyboard("{Tab}");
  expect(dialog.contains(document.elementFromPoint(195, 422))).toBe(true);
});
