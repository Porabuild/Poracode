import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NATIVE_BRIDGE_ARGS, NATIVE_BRIDGE_VERSION, launchNativeBridge } from "./nativeLaunch";
import type { WslLineChildOpts } from "../wslChild";

const tempDirs: string[] = [];
function helpersDir(): string {
  const root = mkdtempSync(join(tmpdir(), "poracode-native-bridge-"));
  tempDirs.push(root);
  const binary = join(root, "wslexec", "linux-arm64", "poracode-wslexec");
  mkdirSync(join(root, "wslexec", "linux-arm64"), { recursive: true });
  writeFileSync(binary, "fixture binary");
  return root;
}

afterEach(() => {
  for (const root of tempDirs.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("native WSL bridge launch", () => {
  it("stages the static wslexec binary and starts bridge-v1 with forwarded env and EOF stdin", async () => {
    const resources = helpersDir();
    const child = new EventEmitter() as unknown as ChildProcess;
    const spawn = vi.fn<(options: WslLineChildOpts) => ChildProcess>((options) => {
      expect(options.distro).toBe("Ubuntu");
      expect(options.argv).toEqual([
        "/home/u/.poracode/wslexec/poracode-wslexec",
        ...NATIVE_BRIDGE_ARGS,
      ]);
      expect(options.stdin).toBe("pipe");
      expect(options.stderr).toBe("ignore");
      expect(options.env).toEqual({
        PORACODE_HOOK_SECRET: "fixture-secret",
        PORACODE_HOOK_PROTOCOL_VERSION: "7",
        PORACODE_BROWSER_MCP_URL: "http://127.0.0.1:4000",
        PORACODE_BROWSER_MCP_TOKEN: "fixture-token",
      });
      options.onLine("boot-line");
      return child;
    });
    const deploy = vi.fn<
      (
        distro: string,
        files: { src: string; relDest: string }[],
      ) => Promise<{ linuxBaseDir: string }>
    >(async (_distro, files) => {
      expect(files).toEqual([
        {
          src: join(resources, "wslexec", "linux-arm64", "poracode-wslexec"),
          relDest: "wslexec/poracode-wslexec",
        },
      ]);
      return { linuxBaseDir: "/home/u/.poracode" };
    });
    const onLine = vi.fn<(line: string) => void>();
    const result = await launchNativeBridge("Ubuntu", {
      secret: "fixture-secret",
      protocolVersion: 7,
      browserMcpUrl: "http://127.0.0.1:4000",
      browserMcpToken: "fixture-token",
      helpersDir: resources,
      probeArch: async () => "arm64",
      deploy,
      spawn,
      onLine,
    });
    expect(result).toBe(child);
    expect(deploy).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
    expect(onLine).toHaveBeenCalledWith("boot-line");
    expect(NATIVE_BRIDGE_VERSION).toBe("3.0.0");
  });

  it("declines startup when architecture, staged binary, or deployment is unavailable", async () => {
    const resources = helpersDir();
    const spawn = vi.fn<(options: WslLineChildOpts) => ChildProcess>(() => {
      throw new Error("must not spawn");
    });
    const base = {
      secret: "fixture-secret",
      protocolVersion: 1,
      helpersDir: resources,
      spawn,
      onLine: () => {},
    };
    await expect(
      launchNativeBridge("Ubuntu", { ...base, probeArch: async () => null }),
    ).resolves.toBeNull();
    await expect(
      launchNativeBridge("Ubuntu", { ...base, probeArch: async () => "x64" }),
    ).resolves.toBeNull();
    await expect(
      launchNativeBridge("Ubuntu", {
        ...base,
        probeArch: async () => "arm64",
        deploy: () => null,
      }),
    ).resolves.toBeNull();
    expect(spawn).not.toHaveBeenCalled();
  });
});
