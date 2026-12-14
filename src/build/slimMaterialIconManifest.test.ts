import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Plugin } from "vite";
import { describe, expect, it } from "vitest";
import { MATERIAL_ICON_MANIFEST_KEYS, slimMaterialIconManifest } from "./slimMaterialIconManifest";

const MANIFEST = createRequire(import.meta.url).resolve(
  "material-icon-theme/dist/material-icons.json",
);

function load(plugin: Plugin, id: string): unknown {
  const hook = plugin.load;
  const handler = typeof hook === "function" ? hook : hook?.handler;
  return handler?.call({} as never, id);
}

describe("slim material icon manifest", () => {
  it("serves only the tables the file icon resolver reads", () => {
    const slim = JSON.parse(load(slimMaterialIconManifest(), `${MANIFEST}?import`) as string);
    const full = JSON.parse(readFileSync(MANIFEST, "utf8"));
    expect(Object.keys(slim)).toEqual([...MATERIAL_ICON_MANIFEST_KEYS]);
    for (const key of MATERIAL_ICON_MANIFEST_KEYS) expect(slim[key]).toEqual(full[key]);
    expect(JSON.stringify(slim).length).toBeLessThan(JSON.stringify(full).length * 0.7);
  });

  it("keeps every table the resolver looks up", () => {
    const resolver = readFileSync(
      join(import.meta.dirname, "../renderer/components/common/fileIcons.ts"),
      "utf8",
    );
    const used = new Set([...resolver.matchAll(/\bmanifest\.(\w+)/gu)].map((match) => match[1]));
    expect(used.size).toBeGreaterThan(0);
    for (const key of used) expect(MATERIAL_ICON_MANIFEST_KEYS).toContain(key);
  });

  it("leaves every other module to the default loader", () => {
    expect(load(slimMaterialIconManifest(), "/repo/package.json")).toBeNull();
  });
});
