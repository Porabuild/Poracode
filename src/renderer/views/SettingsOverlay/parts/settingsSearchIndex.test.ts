// @vitest-environment node

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MessageDescriptor } from "@lingui/core";
import { i18n } from "@/renderer/i18n/i18n";
import { SETTINGS_SEARCH_INDEX, searchSettings } from "./settingsSearchIndex";

/** Anchor literals wired onto rows across the section components. */
function anchorsDeclaredInComponents(): Set<string> {
  const dir = import.meta.dirname;
  const anchorAttr =
    /(?:anchorId|data-settings-anchor|useIgnoreFilesAnchorId|excludePatternsAnchorId)(?:=|:\s*)"([^"]+)"/g;
  const anchors = new Set<string>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".tsx") || file.includes(".test.")) continue;
    const source = readFileSync(join(dir, file), "utf8");
    for (const match of source.matchAll(anchorAttr)) anchors.add(match[1]!);
  }
  return anchors;
}

const t = (descriptor: MessageDescriptor) => i18n._(descriptor);

describe("SETTINGS_SEARCH_INDEX", () => {
  it("makes audio settings searchable in PWA clients", () => {
    const audio = SETTINGS_SEARCH_INDEX.filter((entry) => entry.section === "audio");
    expect(audio.length).toBeGreaterThan(0);
    expect(audio.every((entry) => !entry.desktopOnly)).toBe(true);
  });
  it("uses unique anchors", () => {
    const anchors = SETTINGS_SEARCH_INDEX.map((entry) => entry.anchor);
    expect(new Set(anchors).size).toBe(anchors.length);
  });

  // The whole point of the index is to reuse existing catalog strings so it
  // costs no new translations. If a title/description here drifts from the real
  // source text, it would silently ship untranslated — fail loudly instead.
  // Drift guard: the index is hand-maintained alongside the JSX rows, so keep
  // the two in lockstep. Every entry must have a matching anchor wired onto a
  // row, and every wired anchor must have an entry — no orphans either way.
  it("stays in sync with the anchors wired into the section components", () => {
    const indexAnchors = new Set(SETTINGS_SEARCH_INDEX.map((entry) => entry.anchor));
    const componentAnchors = anchorsDeclaredInComponents();

    const missingFromComponents = [...indexAnchors].filter((a) => !componentAnchors.has(a));
    const orphanedInComponents = [...componentAnchors].filter((a) => !indexAnchors.has(a));

    expect(missingFromComponents).toEqual([]);
    expect(orphanedInComponents).toEqual([]);
  });

  it("references only strings present in the source catalog", () => {
    const catalog = i18n.messages;
    const missing: string[] = [];
    for (const entry of SETTINGS_SEARCH_INDEX) {
      for (const descriptor of [entry.title, entry.description]) {
        if (!descriptor) continue;
        const id = String(descriptor.id);
        if (!(id in catalog)) missing.push(`${entry.anchor}: "${id}"`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe("searchSettings", () => {
  it("finds Remote Access and local network controls on the host", () => {
    expect(
      searchSettings("Remote Access", t).some((r) => r.anchor === "remoteAccess.enabled"),
    ).toBe(true);
    expect(searchSettings("LAN", t).some((r) => r.anchor === "remoteAccess.lan")).toBe(true);
    expect(searchSettings("LAN", t, { remoteSession: true })).not.toContainEqual(
      expect.objectContaining({ anchor: "remoteAccess.lan" }),
    );
  });
  it("returns nothing for a blank query", () => {
    expect(searchSettings("", t)).toEqual([]);
    expect(searchSettings("   ", t)).toEqual([]);
  });

  it("matches a setting title and shows no snippet (the title is the line)", () => {
    const results = searchSettings("prevent sleep", t);
    const hit = results.find((r) => r.anchor === "general.preventSleep");
    expect(hit).toBeDefined();
    expect(hit?.title).toBe("Prevent system sleep");
    expect(hit?.snippet).toBeNull();
  });

  it("matches description-only and surfaces the description snippet", () => {
    // "awake" is in the description, not the title.
    const results = searchSettings("awake", t);
    const hit = results.find((r) => r.anchor === "general.preventSleep");
    expect(hit).toBeDefined();
    expect(hit?.snippet).not.toBeNull();
    expect(hit?.snippet?.toLowerCase()).toContain("awake");
  });

  it("matches keywords and falls back to the title when there is no description", () => {
    // "frosted" is only a keyword of Translucent sidebar, which has no description.
    const results = searchSettings("frosted", t);
    const hit = results.find((r) => r.anchor === "appearance.translucentSidebar");
    expect(hit).toBeDefined();
    expect(hit?.title).toBe("Translucent sidebar");
    expect(hit?.snippet).toBeNull();
  });

  it("is case-insensitive", () => {
    const lower = searchSettings("cookies", t).map((r) => r.anchor);
    const upper = searchSettings("COOKIES", t).map((r) => r.anchor);
    expect(upper).toEqual(lower);
    expect(lower).toContain("browser.allowDataAccess");
  });

  it("matches every query term across title, description, and keywords", () => {
    const anchors = searchSettings("appearance mode", t).map((result) => result.anchor);
    expect(anchors).toContain("appearance.mode");
    expect(searchSettings("appearance missing", t)).toEqual([]);
  });

  it("finds Computer Use options through plugin settings", () => {
    expect(searchSettings("locked computer use", t).map((result) => result.anchor)).toContain(
      "plugins.marketplace",
    );
  });

  it("finds the Skills and MCP settings", () => {
    expect(searchSettings("skills", t).map((result) => result.anchor)).toContain("skills.manage");
    expect(searchSettings("shared", t).map((result) => result.anchor)).toContain("skills.manage");
    expect(searchSettings("mcp", t).map((result) => result.anchor)).toContain("mcpServers.manage");
    expect(searchSettings("crossagent routing", t).map((result) => result.anchor)).toContain(
      "mcpServers.manage",
    );
  });

  it("finds the privacy native crash dump choice", () => {
    expect(searchSettings("native crash dumps", t).map((result) => result.anchor)).toContain(
      "privacy.nativeCrashDumps",
    );
    expect(searchSettings("memory snapshots", t).map((result) => result.anchor)).toContain(
      "privacy.nativeCrashDumps",
    );
  });

  it("hides dev-only settings unless dev mode is on", () => {
    const anchor = "dev.disableCliHookPlugin";
    expect(searchSettings("hook plugin", t).map((r) => r.anchor)).not.toContain(anchor);
    expect(searchSettings("hook plugin", t, { devMode: true }).map((r) => r.anchor)).toContain(
      anchor,
    );
  });

  it("finds normalized client and host-backed settings in remote sessions", () => {
    const remote = { remoteSession: true };
    expect(searchSettings("skills", t, remote).map((r) => r.anchor)).toContain("skills.manage");
    expect(searchSettings("mcp", t, remote).map((r) => r.anchor)).toContain("mcpServers.manage");
    expect(searchSettings("scope", t, remote).map((r) => r.anchor)).toContain(
      "mcpServers.projects",
    );
    expect(searchSettings("plugins", t, remote).map((r) => r.anchor)).toContain(
      "plugins.marketplace",
    );
    expect(searchSettings("auto", t, remote).map((r) => r.anchor)).toContain(
      "usage.autoRefreshMinutes",
    );
    expect(searchSettings("follow-up", t, remote).map((r) => r.anchor)).toContain(
      "threads.followUpBehavior",
    );
    expect(searchSettings("quick remove", t, remote).map((r) => r.anchor)).toContain(
      "threads.defaultThreadRemoval",
    );
    expect(searchSettings("confirm delete", t, remote).map((r) => r.anchor)).toContain(
      "threads.confirmThreadDelete",
    );
    expect(searchSettings("unload idle", t, remote).map((r) => r.anchor)).toContain(
      "threads.unloadIdleThreadsAfter",
    );
    expect(searchSettings("auto", t, remote).map((r) => r.anchor)).toContain(
      "threads.autoArchiveDoneAfter",
    );
    expect(searchSettings("agent sessions", t, remote).map((r) => r.anchor)).toContain(
      "threads.maxActiveAgentSessions",
    );
    expect(searchSettings("terminal shells", t, remote).map((r) => r.anchor)).toContain(
      "threads.maxActiveTerminalShells",
    );
    expect(searchSettings("generation helpers", t, remote).map((r) => r.anchor)).toContain(
      "threads.maxActiveGenerationHelpers",
    );
    expect(searchSettings("side-by-side", t, remote).map((r) => r.anchor)).toContain(
      "general.defaultNewThread",
    );
    expect(searchSettings("lock", t).map((r) => r.anchor)).toContain(
      "general.rightPanelFollowsThread",
    );
    expect(searchSettings("detached", t, remote).map((r) => r.anchor)).toContain(
      "general.rightPanelFollowsThread",
    );
    expect(searchSettings("home scope", t, remote).map((r) => r.anchor)).toContain(
      "general.homeScope",
    );
    expect(searchSettings("panel", t, remote).map((r) => r.anchor)).toContain(
      "terminal.terminalPosition",
    );
    expect(searchSettings("auto", t, remote).map((r) => r.anchor)).toContain(
      "terminal.autoShowTerminalPanel",
    );
    expect(searchSettings("picker", t, remote).map((r) => r.anchor)).toContain(
      "terminal.cliPickerTarget",
    );
    expect(searchSettings("glass", t, remote).map((r) => r.anchor)).toContain(
      "appearance.translucentSidebar",
    );
    expect(searchSettings("colorful project badges", t, remote).map((r) => r.anchor)).toContain(
      "appearance.colorfulProjectBadges",
    );
    expect(searchSettings("monogram", t, remote).map((r) => r.anchor)).toContain(
      "appearance.colorfulProjectBadges",
    );
    expect(searchSettings("review mode", t, remote).map((r) => r.anchor)).toContain(
      "git.gitReviewMode",
    );
  });

  it("hides genuinely desktop-only OS and embedded-browser settings in remote sessions", () => {
    const remote = { remoteSession: true };
    for (const anchor of [
      "browser.allowDataAccess",
      "privacy.nativeCrashDumps",
      "general.editorLsp",
      "general.preventSleep",
      "general.preventScreenLock",
      "general.closeToTray",
      "appearance.sidebarFrosting",
    ]) {
      expect(SETTINGS_SEARCH_INDEX.find((entry) => entry.anchor === anchor)?.desktopOnly).toBe(
        true,
      );
    }
    expect(searchSettings("lsp", t, remote).map((r) => r.anchor)).not.toContain(
      "general.editorLsp",
    );
    expect(searchSettings("sleep", t, remote).map((r) => r.anchor)).not.toContain(
      "general.preventSleep",
    );
    expect(searchSettings("screen lock", t, remote).map((r) => r.anchor)).not.toContain(
      "general.preventScreenLock",
    );
    expect(searchSettings("tray", t, remote).map((r) => r.anchor)).not.toContain(
      "general.closeToTray",
    );
    expect(searchSettings("frosting", t, remote).map((r) => r.anchor)).not.toContain(
      "appearance.sidebarFrosting",
    );
    expect(searchSettings("cookies", t, remote).map((r) => r.anchor)).not.toContain(
      "browser.allowDataAccess",
    );
  });

  it("exposes Windows shell settings only when a Windows host is available, locally or remotely", () => {
    const nonWindows = searchSettings("windows terminal shell", t, { windows: false }).map(
      (result) => result.anchor,
    );
    const localWindows = searchSettings("windows terminal shell", t, { windows: true }).map(
      (result) => result.anchor,
    );
    const remoteWindows = searchSettings("windows terminal shell", t, {
      remoteSession: true,
      windows: true,
    }).map((result) => result.anchor);
    const remoteNonWindows = searchSettings("windows terminal shell", t, {
      remoteSession: true,
      windows: false,
    }).map((result) => result.anchor);

    expect(nonWindows).not.toContain("terminal.windowsShell");
    expect(nonWindows).not.toContain("terminal.windowsInternalShell");
    expect(nonWindows).not.toContain("terminal.windowsShellArguments");
    expect(remoteNonWindows).not.toContain("terminal.windowsShell");
    expect(localWindows).toContain("terminal.windowsShell");
    expect(localWindows).toContain("terminal.windowsInternalShell");
    expect(localWindows).toContain("terminal.windowsShellArguments");
    expect(remoteWindows).toContain("terminal.windowsShell");
    expect(remoteWindows).toContain("terminal.windowsInternalShell");
    expect(remoteWindows).toContain("terminal.windowsShellArguments");
    expect(searchSettings("powershell", t).map((result) => result.anchor)).not.toContain(
      "terminal.windowsShell",
    );
  });

  it("truncates long description snippets", () => {
    const results = searchSettings("subscription plans", t);
    const hit = results.find((r) => r.anchor === "usage.showEstimatedCost");
    expect(hit?.snippet).toBeDefined();
    expect(hit?.snippet?.endsWith("…")).toBe(true);
  });

  it("finds quota display direction when searching remaining or decrease", () => {
    expect(searchSettings("remaining", t).map((r) => r.anchor)).toContain("usage.displayMode");
    expect(searchSettings("decrease", t).map((r) => r.anchor)).toContain("usage.displayMode");
  });
});
