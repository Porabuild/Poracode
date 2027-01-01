import { expect, test } from "bun:test";

for (const path of ["../../../scripts/build-tui.mjs", "./build-smoke.ts"])
  test(`${path} isolates the executable from checkout preloads and dotenv`, async () => {
    const source = await Bun.file(new URL(path, import.meta.url)).text();
    const compile = source.match(/compile:\s*\{([^}]*)\}/u)?.[1];
    expect(compile).toMatch(/autoloadBunfig:\s*false\b/u);
    expect(compile).toMatch(/autoloadDotenv:\s*false\b/u);
  });
