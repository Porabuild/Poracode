import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { completeSet, DesktopHelperBackend, resolveDesktopHelpers } from "./desktopHelperBackend";

describe("desktop helper backend", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("never implicitly opts in when an old profile or verifier is present", async () => {
    const root = resolve("tmp/missing runtime");
    const backend = await resolveDesktopHelpers(join(root, "missing-hostd"), root, "rust");
    expect(backend.requested).toBe("rust");
    expect(backend.pinsHelperPaths({})).toBe(false);
    vi.stubEnv("PORACODE_HELPER_BACKEND", "blood");
    const missing = await resolveDesktopHelpers(join(root, "missing-hostd"), root, "rust");
    const env: NodeJS.ProcessEnv = {};
    missing.configure([], env);
    expect(missing.blood).toBe(false);
    expect(env.PORACODE_HELPER_FALLBACK).toBe("invalid");
    vi.stubEnv("PORACODE_HELPER_BACKEND", "rust");
    const forced = await resolveDesktopHelpers("absent", root, "blood");
    expect(forced.requested).toBe("rust");
    expect(forced.pinsHelperPaths()).toBe(true);
  });

  it.each([
    ["darwin", []],
    ["linux", ["wslfs", "wslexec"]],
    ["win32", ["service-launcher", "pty-job-owner"]],
  ] as const)("requires every program of %s", (platform, own) => {
    const root = resolve("tmp/plan");
    const slots = [
      "execd",
      "credstore",
      "mcp-relay",
      "git-helper",
      "usage-scanner",
      "relay",
      "hook",
      "chrome-native-host",
      ...own,
    ];
    const complete = (names: readonly string[]) =>
      completeSet(
        {
          status: {
            requestedBackend: "blood",
            activeBackend: "blood",
            available: true,
            environmentOverride: false,
            frontendAvailable: false,
            helpers: names.map((slot) => ({
              helper: `poracode-${slot}`,
              helperVersion: "0.1.0",
              protocolVersion: 1,
              arch: "x64",
              platform,
            })),
          },
          paths: Object.fromEntries(
            slots.map((slot) => [slot, join(root, "blood-helpers", slot)]),
          ) as Parameters<typeof completeSet>[0]["paths"],
        },
        root,
        platform,
      );
    expect(complete(slots)).toBe(true);
    for (const slot of slots) expect(complete(slots.filter((name) => name !== slot))).toBe(false);
  });

  // The stand-in for the native verifier is a shell script.
  it.skipIf(process.platform === "win32")(
    "accepts only a complete verified set for this system",
    async () => {
      mkdirSync("tmp", { recursive: true });
      const root = resolve(mkdtempSync(join("tmp", "helper-plan-")));
      const slots = [
        "execd",
        "credstore",
        "mcp-relay",
        "git-helper",
        "usage-scanner",
        "relay",
        "hook",
        "chrome-native-host",
        ...(process.platform === "linux" ? ["wslfs", "wslexec"] : []),
      ];
      const plan = async (paths: Record<string, string>, verified = slots) => {
        const status = {
          requestedBackend: "blood",
          activeBackend: "blood",
          available: true,
          environmentOverride: false,
          frontendAvailable: false,
          helpers: verified.map((slot) => ({
            helper: `poracode-${slot}`,
            helperVersion: "0.1.0",
            protocolVersion: 1,
            arch: "arm64",
            platform: process.platform,
          })),
        };
        const hostd = join(root, "hostd");
        const reply = JSON.stringify({ status, paths });
        writeFileSync(hostd, `#!/bin/sh\ncat <<'EOF'\n${reply}\nEOF\n`, { mode: 0o755 });
        return (await resolveDesktopHelpers(hostd, root, "blood")).blood;
      };
      try {
        const paths = Object.fromEntries(
          slots.map((slot) => [slot, join(root, "blood-helpers", slot)]),
        );
        expect(await plan(paths)).toBe(true);
        for (const slot of slots) {
          const { [slot]: _, ...others } = paths;
          expect(await plan(others)).toBe(false);
          expect(
            await plan(
              paths,
              slots.filter((name) => name !== slot),
            ),
          ).toBe(false);
        }
        expect(await plan({ ...paths, hook: join(root, "elsewhere", "hook") })).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("pins the CLI slots and supervisor discovery to the same set, clearing them together on fallback", () => {
    const paths = {
      execd: "root/execd",
      credstore: "root/credstore",
      "mcp-relay": "root/mcp",
      "git-helper": "root/git",
      "usage-scanner": "root/usage",
      relay: "root/relay",
      hook: "root/hook",
      "chrome-native-host": "root/chrome",
      "pty-job-owner": "root/job",
    };
    const backend = new DesktopHelperBackend("root", "blood", paths);
    const args: string[] = [];
    const env: NodeJS.ProcessEnv = {
      poracode_execd_path: "stale",
      PORACODE_GIT_HELPER_BIN: "sibling",
    };
    backend.configure(args, env);
    expect(args).toEqual([
      "--execd",
      paths.execd,
      "--credstore",
      paths.credstore,
      "--mcp-relay",
      paths["mcp-relay"],
    ]);
    expect(env).toMatchObject({
      PORACODE_EXECD_PATH: paths.execd,
      PORACODE_EXECD_BIN: paths.execd,
      PORACODE_CREDSTORE_BIN: backend.credstore,
      PORACODE_MCP_RELAY_BIN: paths["mcp-relay"],
      PORACODE_GIT_HELPER_BIN: paths["git-helper"],
      PORACODE_USAGE_SCANNER_BIN: paths["usage-scanner"],
      PORACODE_RELAY_BIN: paths.relay,
    });
    expect(backend.chromeNativeHost).toBe("root/chrome");
    expect(backend.jobOwnerRoot).toBe(join("root", "blood-helpers", "pty-job-owner"));
    const given: (string | undefined)[] = [];
    backend.onFallback = () => given.push(backend.chromeNativeHost);
    backend.fallback("credentials");
    expect(backend.chromeNativeHost).toBeUndefined();
    expect(backend.jobOwnerRoot).toBeUndefined();
    expect(backend.pinsHelperPaths({})).toBe(true);
    backend.fallback("initialization");
    expect(given).toEqual([undefined]);
    const next: string[] = [];
    backend.configure(next, env);
    expect(next).toEqual([]);
    expect(env).toEqual({
      PORACODE_DESKTOP_HELPER_BACKEND: "blood",
      PORACODE_HELPER_RESOURCES: "root",
      PORACODE_HELPER_FALLBACK: "credentials",
    });
  });
});
