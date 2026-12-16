import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { COMPUTER_USE_HELPER_PROTOCOL_VERSION } from "@/shared/contracts/computerUse";
import { HelperComputerUseDriver } from "./helper";

it("interrupts a multi-step native action before another command and permits a new user action", async () => {
  const fixture = fileURLToPath(new URL("./__fixtures__/fakeHelper.cjs", import.meta.url));
  const writes: (() => number)[] = [];
  const driver = new HelperComputerUseDriver({
    binaryPath: process.execPath,
    stateDir: ".",
    spawn: () => {
      const child = spawn(process.execPath, [fixture], {
        env: { ...process.env, FAKE_HELPER_PROTOCOL: String(COMPUTER_USE_HELPER_PROTOCOL_VERSION) },
      });
      const write = vi.spyOn(child.stdin, "write");
      writes.push(() => write.mock.calls.length);
      // Interrupt on the handshake response, before the click can be sent.
      if (writes.length === 1) child.stdout.once("data", () => driver.dispose());
      return child;
    },
  });
  try {
    await expect(driver.click({ window: { app: "Synthetic", id: 1 }, x: 1, y: 1 })).rejects.toThrow(
      "interrupted",
    );
    expect(writes.map((count) => count())).toEqual([1]);
    await expect(driver.describeStatus()).resolves.toMatchObject({ backend: "helper" });
    expect(writes).toHaveLength(2);
    await driver.close();
    await expect(driver.describeStatus()).rejects.toThrow("closed");
    expect(writes).toHaveLength(2);
  } finally {
    await driver.close();
    vi.restoreAllMocks();
  }
});
