import { build } from "esbuild";
import { expect, it } from "vitest";

it.each(["src/backend/index.ts", "src/server/headlessRemoteComposition.ts"])(
  "%s ships the managed profile reader without the offline writers",
  async (entry) => {
    const { metafile, outputFiles } = await build({
      entryPoints: [entry],
      platform: "node",
      format: "esm",
      packages: "external",
      bundle: true,
      write: false,
      metafile: true,
      logLevel: "silent",
      external: ["*.node", "*.wasm", "*.css", "*.png", "*.html", "*.svg", "*.md"],
    });
    const inputs = Object.keys(metafile.inputs).map((path) => path.replaceAll("\\", "/"));
    expect(inputs).toContain("src/host/db/profileConnection.ts");
    expect(inputs).toContain("src/host/db/databaseRegistry.ts");
    expect(
      inputs.filter(
        (path) =>
          path.includes(".testFixtures.") ||
          /\/host\/db\/(?:connection|migrations|projectDeduplication|runtimeStreamLegacyMigration)\.ts$/.test(
            path,
          ),
      ),
    ).toEqual([]);
    // Readers used to prepare every write statement as a side effect of
    // reading a single stream or checking for an image reference.
    for (const file of outputFiles) {
      expect(
        file.text.match(
          /\bINSERT (?:OR IGNORE )?INTO (?:thread_runtime_item_(?:stream_heads|image_refs)|runtime_inline_image_blobs)\b/gi,
        ),
      ).toBeNull();
    }
  },
);
