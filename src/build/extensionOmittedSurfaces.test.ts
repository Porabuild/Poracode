import { existsSync } from "node:fs";
import type { Plugin } from "vite";
import { describe, expect, it } from "vitest";
import {
  MainView,
  PullRequestsOverlay,
  XTermSurface,
} from "../renderer/sidebar/extensionOmittedSurfaces";
import { extensionOmittedSurfaces } from "./extensionOmittedSurfaces";

function resolveWith(plugin: Plugin, source: string): unknown {
  const hook = plugin.resolveId;
  const handler = typeof hook === "function" ? hook : hook?.handler;
  return handler?.call({} as never, source, undefined, { isEntry: false } as never);
}

describe("extension omitted surfaces", () => {
  it("points each omitted root at a stub that keeps its export name", () => {
    const plugin = extensionOmittedSurfaces();
    for (const [specifier, surface] of [
      ["@/renderer/views/MainView/MainView", MainView],
      ["@/renderer/components/terminal/XTermSurface", XTermSurface],
      ["@/renderer/views/PullRequestsOverlay/PullRequestsOverlay", PullRequestsOverlay],
    ] as const) {
      const target = resolveWith(plugin, specifier);
      expect(typeof target).toBe("string");
      expect(existsSync(target as string)).toBe(true);
      expect(target).toMatch(/[\\/]sidebar[\\/]extensionOmittedSurfaces\.tsx$/u);
      expect(surface()).toBeNull();
    }
  });

  it("leaves every other module alone, including the surfaces' own children", () => {
    const plugin = extensionOmittedSurfaces();
    expect(resolveWith(plugin, "@/renderer/sidebar/ChatSidebarView")).toBeNull();
    expect(resolveWith(plugin, "@/renderer/views/MainView/parts/Sidebar")).toBeNull();
    expect(resolveWith(plugin, "./MainView")).toBeNull();
  });
});
