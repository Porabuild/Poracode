import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import type { SettingsSection } from "./types";
import { MobileSettingsIndex } from "./MobileSettingsIndex";

describe("MobileSettingsIndex Crews entry", () => {
  it("routes the compact device settings index to Audio", () => {
    const onOpenSection = vi.fn<(section: SettingsSection) => void>();
    renderWithI18n(
      <MobileSettingsIndex
        screen="device"
        hasDesktop={true}
        showArchived={false}
        onOpenDesktop={() => {}}
        onOpenSchedules={() => {}}
        onOpenSection={onOpenSection}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Audio/ }));
    expect(onOpenSection).toHaveBeenCalledWith("audio");
  });
  it("routes the compact desktop settings list to Crews", () => {
    // Crews belong to the desktop (or paired host), so they are listed with its
    // settings rather than the device's own.
    const onOpenSection = vi.fn<() => void>();
    renderWithI18n(
      <MobileSettingsIndex
        screen="desktop"
        hasDesktop
        showArchived={false}
        onOpenDesktop={() => {}}
        onOpenSchedules={() => {}}
        onOpenSection={onOpenSection}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Crews/ }));
    expect(onOpenSection).toHaveBeenCalledWith("crews");
  });
  it("routes the host-backed Skills, Plugins, Search, Threads and unified Agents rows", () => {
    // These act on the host that runs the agents, so they sit with its pages.
    const onOpenSection = vi.fn<(section: SettingsSection) => void>();
    renderWithI18n(
      <MobileSettingsIndex
        screen="desktop"
        hasDesktop
        showArchived={false}
        onOpenDesktop={() => {}}
        onOpenSchedules={() => {}}
        onOpenSection={onOpenSection}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Skills/ }));
    expect(onOpenSection).toHaveBeenLastCalledWith("skills");
    fireEvent.click(screen.getByRole("button", { name: /^Plugins/ }));
    expect(onOpenSection).toHaveBeenLastCalledWith("plugins");
    fireEvent.click(screen.getByRole("button", { name: /^Search/ }));
    expect(onOpenSection).toHaveBeenLastCalledWith("search");
    fireEvent.click(screen.getByRole("button", { name: /^Worktrees/ }));
    expect(onOpenSection).toHaveBeenLastCalledWith("worktrees");
    fireEvent.click(screen.getByRole("button", { name: /^Threads/ }));
    expect(onOpenSection).toHaveBeenLastCalledWith("threads");
    expect(screen.queryByRole("button", { name: /^Agent Registry/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Agents/ }));
    expect(onOpenSection).toHaveBeenLastCalledWith("agentsGeneral");
  });
  it("keeps Shortcuts on the device page because keybindings are local to it", () => {
    const onOpenSection = vi.fn<(section: SettingsSection) => void>();
    renderWithI18n(
      <MobileSettingsIndex
        screen="device"
        hasDesktop={true}
        showArchived={false}
        onOpenDesktop={() => {}}
        onOpenSchedules={() => {}}
        onOpenSection={onOpenSection}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Shortcuts/ }));
    expect(onOpenSection).toHaveBeenCalledWith("shortcuts");
  });
});
