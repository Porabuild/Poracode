import { readFileSync } from "node:fs";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nTestWrapper } from "@/renderer/testUtils/i18n";

vi.mock("@/renderer/bridge", () => ({
  isDevApp: () => false,
  isRemoteSession: () => true,
}));
vi.mock("@/renderer/clientRuntime", () => ({
  hasClientCapability: (capability: string) => capability === "manageRemoteEnvironments",
}));
vi.mock("@/renderer/state/agentStatusesStore", () => ({
  useAgentStatusesStore: (selector: (state: unknown) => unknown) =>
    selector({
      agentStatuses: [
        { kind: "grok", label: "Grok Build", installed: true, capabilities: {} },
        { kind: "grok:work", label: "Grok Build Work", installed: true, capabilities: {} },
        { kind: "cursor", label: "Grok Build SDK", installed: true, capabilities: {} },
        { kind: "cursor:work", label: "Grok Build Work SDK", installed: true, capabilities: {} },
      ],
      wslAgentStatuses: [],
    }),
}));

import { SIDEBAR_SHORTCUT_IDS } from "@/shared/settings";
import {
  useNativeRemoteShortcutDestinations,
  useSettingsShortcutDestinations,
} from "./settingsNavigation";

const fixture = JSON.parse(
  readFileSync("protocol/remote/v3/fixtures/client-home-shortcuts.json", "utf8"),
) as { core: string[]; remoteSettings: string[]; expectedIDs: string[] };

describe("remote Settings shortcut catalog", () => {
  it("keeps the native-shared catalog locked to the iOS fixture", () => {
    const { result } = renderHook(useNativeRemoteShortcutDestinations, {
      wrapper: I18nTestWrapper,
    });
    const nativeSharedDestinations = result.current.filter(
      (destination) => destination.id !== "memory",
    );
    expect(nativeSharedDestinations.map((destination) => destination.id)).toEqual(
      fixture.remoteSettings,
    );
    expect(SIDEBAR_SHORTCUT_IDS).toEqual(fixture.core);
    expect([
      ...SIDEBAR_SHORTCUT_IDS,
      ...nativeSharedDestinations.map((destination) => `settings:${destination.id}`),
    ]).toEqual(fixture.expectedIDs);
  });

  it("offers one settings destination per shared profile", () => {
    const { result } = renderHook(useSettingsShortcutDestinations, { wrapper: I18nTestWrapper });
    const ids = result.current.map((destination) => destination.id);
    expect(ids.filter((id) => id.endsWith(":work"))).toEqual(["agents:grok:work"]);
    expect(ids).toContain("agents:grok");
    expect(ids).not.toContain("agents:cursor");
  });

  it("exposes every visible PWA Settings page in the web sidebar shortcut catalog", () => {
    const { result } = renderHook(useSettingsShortcutDestinations, {
      wrapper: I18nTestWrapper,
    });
    const ids = result.current.map((destination) => destination.id);
    for (const section of [
      "threads",
      "search",
      "shortcuts",
      "acpRegistry",
      "skills",
      "mcpServers",
      "plugins",
      "remoteServers",
    ]) {
      expect(ids).toContain(section);
    }
    for (const desktopOnly of ["privacy", "browser", "about"]) {
      expect(ids).not.toContain(desktopOnly);
    }
  });
});
