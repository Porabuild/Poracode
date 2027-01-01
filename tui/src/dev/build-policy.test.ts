import { expect, test } from "bun:test";
test("shipped executables ignore launch-directory Bun preloads", async () => {
  const script = await Bun.file(new URL("../../../scripts/build-tui.mjs", import.meta.url)).text();
  expect(script).toMatch(/compile:\s*\{[^}]*autoloadBunfig:\s*false/u);
});
