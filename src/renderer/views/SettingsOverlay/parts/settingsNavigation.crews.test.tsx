import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nTestWrapper } from "@/renderer/testUtils/i18n";

vi.mock("@/renderer/bridge", () => ({
  isDevApp: () => false,
  isRemoteSession: () => true,
}));

import {
  isSettingsSectionVisible,
  isSettingsShortcutVisible,
  useSettingsNavigation,
  useSettingsSectionLabel,
} from "./settingsNavigation";
import { SETTINGS_SEARCH_INDEX } from "./settingsSearchIndex";
import type { SettingsSection } from "./types";

describe("remote settings navigation", () => {
  it("exposes Audio to PWA clients in the personal group", () => {
    const { result } = renderHook(() => useSettingsNavigation(), { wrapper: I18nTestWrapper });
    expect(result.current.isSectionVisible("audio")).toBe(true);
    expect(
      result.current.sectionGroups
        .find((group) => group.id === "personal")
        ?.sections.some((section) => section.id === "audio"),
    ).toBe(true);
  });
  it("keeps Crews visible in the Agents group for remote clients", () => {
    const { result } = renderHook(() => useSettingsNavigation(), { wrapper: I18nTestWrapper });
    const agents = result.current.sectionGroups.find((group) => group.id === "agents");
    expect(agents?.sections.some((section) => section.id === "crews")).toBe(true);
    expect(result.current.isSectionVisible("crews")).toBe(true);
  });

  it("lists the host-backed pages a remote client manages on its paired host", () => {
    const { result } = renderHook(() => useSettingsNavigation(), { wrapper: I18nTestWrapper });
    const groups = result.current.sectionGroups;
    const groupOf = (id: string) =>
      groups.find((group) => group.sections.some((section) => section.id === id))?.id;
    for (const section of [
      "agents",
      "acpRegistry",
      "skills",
      "mcpServers",
      "plugins",
      "search",
      "threads",
      "shortcuts",
    ] as const) {
      expect(result.current.isSectionVisible(section)).toBe(true);
    }
    // Grouped where the desktop lists them, so both clients read the same.
    expect(groupOf("shortcuts")).toBe("personal");
    expect(groupOf("threads")).toBe("workspace");
    expect(groupOf("search")).toBe("workspace");
    expect(groupOf("skills")).toBe("agents");
    expect(groupOf("mcpServers")).toBe("agents");
    expect(groupOf("plugins")).toBe("agents");
  });

  it("keeps the pages that change the desktop machine itself hidden on remote clients", () => {
    for (const section of ["privacy", "remoteServers", "browser", "about"] as const) {
      expect(isSettingsSectionVisible(section, true)).toBe(false);
      expect(isSettingsSectionVisible(section, false)).toBe(true);
    }
  });

  it("hides the same sections from settings search that the remote sidebar hides", () => {
    // The command palette filters with this check, so a PWA search never opens
    // a page that has no sidebar entry.
    const remoteHits = SETTINGS_SEARCH_INDEX.filter((entry) =>
      isSettingsSectionVisible(entry.section, true),
    );
    expect(remoteHits.some((entry) => entry.anchor === "threads.followUpBehavior")).toBe(true);
    expect(remoteHits.some((entry) => entry.section === "crews")).toBe(true);
    expect(remoteHits.some((entry) => entry.section === "browser")).toBe(false);
    expect(remoteHits.some((entry) => entry.section === "privacy")).toBe(false);
  });

  it("titles the pages a remote client reaches only through Settings", () => {
    const { result, rerender } = renderHook(
      ({ id }: { id: SettingsSection }) => useSettingsSectionLabel(id),
      { wrapper: I18nTestWrapper, initialProps: { id: "skills" as SettingsSection } },
    );
    expect(result.current).toBe("Skills");
    rerender({ id: "mcpServers" });
    expect(result.current).toBe("MCP Servers");
    rerender({ id: "acpRegistry" });
    expect(result.current).toBe("Agent Registry");
    rerender({ id: "threads" });
    expect(result.current).toBe("Threads");
  });

  it("keeps the shared shortcut catalog narrower than remote settings navigation", () => {
    // Sidebar shortcuts are pinned to the native apps' home shortcuts; a page
    // opened to remote clients stays reachable from Settings without joining it.
    expect(isSettingsShortcutVisible("agentsGeneral", true)).toBe(true);
    expect(isSettingsShortcutVisible("agentsGeneral", false)).toBe(true);
    for (const section of [
      "agents",
      "acpRegistry",
      "skills",
      "mcpServers",
      "plugins",
      "search",
      "threads",
      "shortcuts",
    ] as const) {
      expect(isSettingsShortcutVisible(section, true)).toBe(false);
      expect(isSettingsShortcutVisible(section, false)).toBe(true);
    }
  });
});
