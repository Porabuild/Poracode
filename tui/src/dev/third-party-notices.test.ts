import { expect, test } from "bun:test";
import { join } from "node:path";
import notices from "../../THIRD_PARTY_NOTICES.txt" with { type: "text" };

test("the standalone notices match the vendored TUI and installed OpenTUI native package", async () => {
  const root = join(import.meta.dir, "../..");
  const native = join(root, "node_modules/@opentui", `core-${process.platform}-${process.arch}`);
  const pkg = await Bun.file(join(native, "package.json")).json();
  expect(notices).toContain(`OpenTUI ${pkg.version} native library (${pkg.license})`);
  expect(notices).toContain(await Bun.file(join(root, "opencode/LICENSE")).text());
  for (const file of ["LICENSE", "FFMPEG-SOURCE.md", "LICENSE-FFMPEG", "LICENSE-ZLIB"]) {
    expect(notices).toContain(await Bun.file(join(native, file)).text());
  }
});
