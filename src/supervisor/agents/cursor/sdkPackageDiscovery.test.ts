import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runNativeCommand } from "@/shared/native/runNativeCommand";
import { discoverCursorSdkPackage } from "./sdkPackageDiscovery";

const runCommand = vi.hoisted(() => vi.fn<typeof runNativeCommand>());
vi.mock("@/shared/native/runNativeCommand", async (original) => ({
  ...(await original<typeof import("@/shared/native/runNativeCommand")>()),
  runNativeCommand: runCommand,
}));

let projectDirectory: string | undefined;
afterEach(async () => {
  vi.mocked(runNativeCommand).mockReset();
  if (projectDirectory) await rm(projectDirectory, { recursive: true, force: true });
  projectDirectory = undefined;
});

describe("Cursor SDK package manager discovery", () => {
  it("uses bounded native probes with only the supplied environment", async () => {
    projectDirectory = await mkdtemp(join(tmpdir(), "poracode-cursor-discovery-"));
    const env = { PATH: "/custom/path" };
    vi.mocked(runNativeCommand).mockImplementation(async (command) => {
      if (command === "npm") return { stdout: "/missing/global/node_modules\n", stderr: "" };
      throw new Error("pnpm is unavailable");
    });

    await discoverCursorSdkPackage({
      projectCwd: projectDirectory,
      platform: "linux",
      arch: "x64",
      includeGlobal: true,
      env,
    });

    expect(runNativeCommand).toHaveBeenCalledTimes(2);
    expect(runNativeCommand).toHaveBeenCalledWith("npm", ["root", "-g"], {
      env,
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    });
    expect(runNativeCommand).toHaveBeenCalledWith("pnpm", ["root", "-g"], {
      env,
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    });
  });
});
