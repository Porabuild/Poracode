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
  return handler?.call({} as never, id, {} as never);
}

describe("slim material icon manifest", () => {
  it("serves only the tables the file icon resolver reads", () => {
    const slim = JSON.parse(load(slimMaterialIconManifest(), `${MANIFEST}?import`) as string);
    const full = JSON.parse(readFileSync(MANIFEST, "utf8"));
    expect(Object.keys(slim)).toEqual([...MATERIAL_ICON_MANIFEST_KEYS]);
    for (const key of MATERIAL_ICON_MANIFEST_KEYS) expect(slim[key]).toEqual(full[key]);
    expect(JSON.stringify(slim).length).toBeLessThan(JSON.stringify(full).length * 0.7);
  });

  it.each(["common", "composer"])("keeps every table the %s resolver looks up", (folder) => {
    const source = readFileSync(
      join(import.meta.dirname, `../renderer/components/${folder}/fileIcons.ts`),
      "utf8",
    );
    const binding = /^import (\w+) from "material-icon-theme\/dist\/material-icons\.json";$/mu.exec(
      source,
    )?.[1];
    expect(binding).toBeDefined();
    const code = source
      .split("\n")
      .filter((line) => !/^\s*(?:\/\/|\/?\*|import )/u.test(line))
      .join("\n");
    const reads = [...code.matchAll(new RegExp(`\\b${binding}\\.(\\w+)`, "gu"))];
    // Any other use (bracket access, destructuring, passing it along) could
    // reach a table the plugin strips, so only plain property reads pass.
    expect(code.match(new RegExp(`\\b${binding}\\b`, "gu"))).toHaveLength(reads.length);
    expect(reads.length).toBeGreaterThan(0);
    for (const [, key] of reads) expect(MATERIAL_ICON_MANIFEST_KEYS).toContain(key);
  });

  it("leaves every other module to the default loader", () => {
    expect(load(slimMaterialIconManifest(), "/repo/package.json")).toBeNull();
  });
});
