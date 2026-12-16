import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "@/shared/sqliteCompat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as asyncReads from "@/host/db/asyncReads";
import * as asyncWrites from "@/host/db/asyncWrites";
import type { Project, ProjectLocation } from "@/shared/contracts";
import { isValidProjectIconDataUrl } from "@/shared/projectIcon";
import { detectProjectIconFile, listProjectIconFiles } from "./discoverProjectIcon";
import { extractIcnsPng, resolveProjectIconDataUrl } from "./encodeProjectIcon";
import {
  attachCachedProjectIconFromMemory,
  attachCachedProjectIcons,
  attachCachedProjectIconsFromMemory,
  clearNativeProjectIconCacheForTests,
  PROJECT_ICON_CACHE_KEY,
  ProjectIconRefreshCoordinator,
  readProjectIconCacheEntriesAsync,
  refreshNativeProjectIconCache,
  refreshProjectIconCache,
} from "./projectIconCache";

// Minimal 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const TINY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#8b7bff"/></svg>`;

function makeIcnsWithPng(tag: string, png: Buffer): Buffer {
  const chunkLen = 8 + png.byteLength;
  const totalLen = 8 + chunkLen;
  const buf = Buffer.alloc(totalLen);
  buf.write("icns", 0, "ascii");
  buf.writeUInt32BE(totalLen, 4);
  buf.write(tag, 8, "ascii");
  buf.writeUInt32BE(chunkLen, 12);
  png.copy(buf, 16);
  return buf;
}

describe("host project icon discovery, encoding & cache", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "poracode-icon-host-"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearNativeProjectIconCacheForTests();
    rmSync(root, { recursive: true, force: true });
  });

  const loc = (): ProjectLocation =>
    process.platform === "win32" ? { kind: "windows", path: root } : { kind: "posix", path: root };

  const writeRel = (rel: string, content: string | Buffer = TINY_PNG) => {
    const full = join(root, ...rel.split("/"));
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  };

  it("discovers Electron/desktop app icons (build/icon.png, public/app-icon.svg) ahead of web favicons", () => {
    writeRel("public/favicon.svg", TINY_SVG);
    writeRel("public/app-icon.svg", TINY_SVG);
    writeRel("build/icon.png", TINY_PNG);

    const listed = listProjectIconFiles(loc());
    // Vector app icon (`public/app-icon.svg`, tier 0 subtier 3) beats raster
    // `build/icon.png` (tier 0 subtier 4) at the same depth, and both beat web favicons.
    expect(listed[0]).toBe("public/app-icon.svg");
    expect(listed[1]).toBe("build/icon.png");
    expect(listed).toContain("public/favicon.svg");
    expect(detectProjectIconFile(loc())).toBe("public/app-icon.svg");
  });

  it("discovers iOS AppIcon.appiconset and nested monorepo icons while skipping node_modules", () => {
    writeRel("node_modules/pkg/favicon.svg", TINY_SVG);
    writeRel("ios/App/Assets.xcassets/AppIcon.appiconset/icon-128.png", TINY_PNG);
    writeRel("website/public/favicon.svg", TINY_SVG);

    const listed = listProjectIconFiles(loc());
    expect(listed[0]).toBe("ios/App/Assets.xcassets/AppIcon.appiconset/icon-128.png");
    expect(listed).toContain("website/public/favicon.svg");
    expect(listed.some((p) => p.includes("node_modules"))).toBe(false);
  });

  it("extracts embedded PNG from macOS .icns containers", async () => {
    const icns = makeIcnsWithPng("ic07", TINY_PNG);
    expect(extractIcnsPng(icns, 64 * 1024)?.equals(TINY_PNG)).toBe(true);

    writeRel("build/icon.icns", icns);
    const resolved = await resolveProjectIconDataUrl(loc(), undefined);
    expect(resolved.complete).toBe(true);
    expect(resolved.dataUrl?.startsWith("data:image/png;base64,")).toBe(true);
    expect(isValidProjectIconDataUrl(resolved.dataUrl ?? undefined)).toBe(true);
  });

  it("respects explicit lucide and none specs without returning a data URL", async () => {
    writeRel("public/app-icon.svg", TINY_SVG);
    expect(
      (await resolveProjectIconDataUrl(loc(), { kind: "lucide", name: "rocket" })).dataUrl,
    ).toBeNull();
    expect((await resolveProjectIconDataUrl(loc(), { kind: "none" })).dataUrl).toBeNull();
  });

  it("caches resolved data URLs in SQLite app_state and attaches them on read", async () => {
    writeRel("public/app-icon.svg", TINY_SVG);
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");

    const project: Project = {
      id: "proj-1",
      name: "Pora.code",
      location: loc(),
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    const updated = await refreshProjectIconCache(sqlite, [project]);
    expect(updated).toBe(true);
    expect(
      sqlite.prepare("SELECT value FROM app_state WHERE key = ?").get(PROJECT_ICON_CACHE_KEY),
    ).toBeTruthy();

    // Second refresh with unchanged project is a no-op.
    expect(await refreshProjectIconCache(sqlite, [project])).toBe(false);

    const hydrated = attachCachedProjectIcons([project], sqlite);
    expect(hydrated[0]?.iconDataUrl?.startsWith("data:image/svg+xml;base64,")).toBe(true);

    // Explicit `icon: "none"` suppresses the cached data URL.
    const optedOut = attachCachedProjectIcons([{ ...project, icon: "none" }], sqlite);
    expect(optedOut[0]?.iconDataUrl).toBeUndefined();
    sqlite.close();
  });

  it("recomputes pre-upgrade cache versions, preserves future versions, and ignores corrupt cache payloads", async () => {
    writeRel("public/app-icon.svg", TINY_SVG);
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");

    const project: Project = {
      id: "proj-upgrade",
      name: "Pora.code",
      location: loc(),
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    // Pre-upgrade discoveryVersion 0 is recomputed on refresh.
    const key = `${root}|auto`;
    sqlite.prepare("INSERT INTO app_state (key, value) VALUES (?, ?)").run(
      PROJECT_ICON_CACHE_KEY,
      JSON.stringify({
        version: 1,
        entries: { [project.id]: { key, dataUrl: null, discoveryVersion: 0 } },
      }),
    );
    expect(await refreshProjectIconCache(sqlite, [project])).toBe(true);
    expect(attachCachedProjectIcons([project], sqlite)[0]?.iconDataUrl).toMatch(
      /^data:image\/svg\+xml;base64,/,
    );

    // Future discoveryVersion is preserved without downgrading.
    const futureUrl = `data:image/png;base64,${TINY_PNG.toString("base64")}`;
    sqlite.prepare("UPDATE app_state SET value = ? WHERE key = ?").run(
      JSON.stringify({
        version: 1,
        entries: { [project.id]: { key, dataUrl: futureUrl, discoveryVersion: 999 } },
      }),
      PROJECT_ICON_CACHE_KEY,
    );
    expect(await refreshProjectIconCache(sqlite, [project])).toBe(false);
    expect(attachCachedProjectIcons([project], sqlite)[0]?.iconDataUrl).toBe(futureUrl);

    // Corrupt or unsafe data URL entries are ignored safely.
    sqlite.prepare("UPDATE app_state SET value = ? WHERE key = ?").run(
      JSON.stringify({
        version: 1,
        entries: {
          [project.id]: { key, dataUrl: "javascript:alert(1)", discoveryVersion: 1 },
        },
      }),
      PROJECT_ICON_CACHE_KEY,
    );
    expect(attachCachedProjectIcons([project], sqlite)[0]?.iconDataUrl).toBeUndefined();

    // Cancelled refresh performs no DB write.
    sqlite.prepare("DELETE FROM app_state").run();
    expect(await refreshProjectIconCache(sqlite, [project], { isCancelled: () => true })).toBe(
      false,
    );
    expect(
      sqlite.prepare("SELECT value FROM app_state WHERE key = ?").get(PROJECT_ICON_CACHE_KEY),
    ).toBeUndefined();
    sqlite.close();
  });

  it("refreshes, caches in memory, and hydrates via native async app_state ops without getSqlite", async () => {
    writeRel("public/app-icon.svg", TINY_SVG);
    const appState = new Map<string, string>();
    const mockWriter = {
      isReady: true,
      executeOp: vi.fn<(op: string, payload: unknown) => Promise<null>>(async (op, payload) => {
        if (op !== "set_state") throw new Error(`Unexpected op ${op}`);
        const { key, value } = payload as { key: string; value: string };
        appState.set(key, value);
        return null;
      }),
    };
    vi.spyOn(asyncWrites, "getAsyncDatabaseWrites").mockReturnValue(
      mockWriter as unknown as ReturnType<typeof asyncWrites.getAsyncDatabaseWrites>,
    );
    vi.spyOn(asyncReads, "readDatabaseAsync").mockImplementation(async (op, args) => {
      if (op !== "state") throw new Error(`Unexpected read op ${op}`);
      const [key] = args as [string];
      return (appState.get(key) ?? null) as never;
    });

    const project: Project = {
      id: "proj-native",
      name: "Pora.code",
      location: loc(),
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    expect(await refreshNativeProjectIconCache([project])).toBe(true);
    expect(mockWriter.executeOp).toHaveBeenCalledTimes(1);
    expect(appState.has(PROJECT_ICON_CACHE_KEY)).toBe(true);

    const [hydratedList] = attachCachedProjectIconsFromMemory([project]);
    expect(hydratedList?.iconDataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(attachCachedProjectIconFromMemory(project).iconDataUrl).toBe(hydratedList?.iconDataUrl);

    // Cold-start simulation: clear memory cache, keep persisted app_state, and ensure coordinator
    // hydrates memory and notifies `onUpdated` once even though `app_state` did not change.
    clearNativeProjectIconCacheForTests();
    expect(attachCachedProjectIconFromMemory(project).iconDataUrl).toBeUndefined();

    const entries = await readProjectIconCacheEntriesAsync();
    expect(entries["proj-native"]?.dataUrl).toBe(hydratedList?.iconDataUrl);

    clearNativeProjectIconCacheForTests();
    vi.useFakeTimers();
    const onUpdated = vi.fn<() => void>();
    const coordinator = new ProjectIconRefreshCoordinator({
      getProjects: () => [project],
      onUpdated,
    });
    coordinator.schedule();
    await vi.advanceTimersByTimeAsync(200);
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(attachCachedProjectIconFromMemory(project).iconDataUrl).toBe(hydratedList?.iconDataUrl);

    // Subsequent unchanged run does not re-notify or re-write.
    coordinator.schedule();
    await vi.advanceTimersByTimeAsync(200);
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(mockWriter.executeOp).toHaveBeenCalledTimes(1);
    await coordinator.dispose();
  });
});
