import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerChromeNativeHost } from "@/shared/host/browser/external/chromeNativeHost";
import { registerSelectedChromeNativeHost } from "./chromeNativeHostRegistration";

vi.mock("@/shared/host/browser/external/chromeNativeHost", () => ({
  registerChromeNativeHost: vi.fn<typeof registerChromeNativeHost>(),
}));

describe("selected Chrome native host", () => {
  beforeEach(() => vi.clearAllMocks());

  it("registers the default host again once the selection is given up", async () => {
    const binaries: (string | undefined)[] = [];
    const first = Promise.withResolvers<void>();
    vi.mocked(registerChromeNativeHost).mockImplementation(async ({ binaryPath }) => {
      binaries.push(binaryPath);
      if (binaries.length === 1) await first.promise;
      return undefined as never;
    });
    let selected: string | undefined = "/blood/poracode-chrome-native-host";
    let changed = () => {};
    registerSelectedChromeNativeHost(
      {
        homeDir: "/home/user",
        selectedBinary: () => selected,
        onSelectionChange: (listener) => {
          changed = listener;
        },
      },
      "/home/user/.poracode/chrome",
    );
    await vi.waitFor(() => expect(binaries).toEqual([selected]));
    selected = undefined;
    changed();
    // The default host must not be overtaken by the write that is still running.
    await Promise.resolve();
    expect(binaries).toHaveLength(1);
    first.resolve();
    await vi.waitFor(() => expect(binaries).toHaveLength(2));
    expect(binaries[1]).toBeUndefined();
  });
});
