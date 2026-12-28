import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { registerChromeNativeHost } from "./chromeNativeHost";

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

it("registers the selected host and returns to the bundled one when it is gone", async () => {
  const home = mkdtempSync(join(tmpdir(), "poracode-chrome-host-"));
  homes.push(home);
  const bundled = join(home, "bundled");
  const selected = join(home, "selected");
  writeFileSync(bundled, "bundled");
  writeFileSync(selected, "selected");
  vi.stubEnv("PORACODE_CHROME_NATIVE_HOST_BIN", bundled);
  // The Windows form writes one manifest and leaves browser profiles alone.
  const register = async (binaryPath?: string) => {
    const { manifests } = await registerChromeNativeHost({
      hostDir: join(home, "bridge"),
      homeDir: home,
      platform: "win32",
      env: {},
      extensionIds: ["fixture"],
      setRegistryDefault: async () => undefined,
      ...(binaryPath ? { binaryPath } : {}),
    });
    return JSON.parse(readFileSync(manifests[0]!, "utf8")).path;
  };
  expect(await register()).toBe(bundled);
  expect(await register(selected)).toBe(selected);
  rmSync(selected);
  expect(await register(selected)).toBe(bundled);
});
