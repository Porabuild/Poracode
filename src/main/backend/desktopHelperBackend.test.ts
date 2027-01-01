import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import {
  computeDatabaseRegistryDigest,
  LATEST_SCHEMA_VERSION,
} from "@/shared/host/db/databaseRegistry";
import * as programs from "@/shared/native/bloodPrograms";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { completeSet, DesktopHelperBackend, resolveDesktopHelpers } from "./desktopHelperBackend";

// Use the packager's inventory to check the native plan consumer independently.
const { layout } = createRequire(import.meta.url)("../../../build/blood-helpers.cjs") as {
  layout(
    platform: string,
    arches: string[],
  ): { slot: string; dir: string; files: { target: string; filename: string }[] }[];
};
function packagedPaths(root: string, platform: string, arch: string) {
  return Object.fromEntries(
    layout(platform, [arch]).map(({ slot, dir, files }) => [
      slot,
      join(root, "blood-helpers", dir, files[0]!.target, files[0]!.filename),
    ]),
  );
}

function stagePrograms(paths: Record<string, string>) {
  for (const [slot, path] of Object.entries(paths)) {
    const target =
      process.platform === "darwin" ? "darwin-universal" : `${process.platform}-${process.arch}`;
    const common = {
      helper: "poracode-" + slot,
      helperVersion: "0.2.0",
      protocolVersion: 1,
      clientProtocolVersion: 1,
      platform: process.platform,
      arch: process.arch,
    };
    const hello =
      slot === "hostd"
        ? {
            ...common,
            remoteProtocolVersion: 17,
            capabilities: [
              "owner-lease-v1",
              "data-fence-v1",
              "embedded-hostdb-v1",
              "managed-stdio-v2",
              "remote-http-v1",
            ],
          }
        : slot === "hostdb-writer"
          ? {
              ...common,
              formatVersion: 1,
              latestSchemaVersion: LATEST_SCHEMA_VERSION,
              registryDigest: computeDatabaseRegistryDigest(),
            }
          : slot === "computer-use"
            ? {
                ...common,
                helperVersion: "0.5.1",
                protocolVersion: 4,
                clientProtocolVersion: 4,
                minClientProtocolVersion: 1,
                displayServer: null,
                screenLocked: false,
                lockedUse: {
                  supported: process.platform === "darwin",
                  signed: false,
                  paused: false,
                  active: false,
                },
                permissions: { accessibility: "unknown", screenRecording: "unknown" },
                capabilities: {
                  backgroundPointer: true,
                  backgroundKeyboard: true,
                  backgroundChords: true,
                  accessibilityTree: true,
                  elementActions: true,
                  occludedCapture: true,
                  foregroundInput: true,
                  launchApp: true,
                  stableWindowIds: true,
                },
                notes: [],
              }
            : { ...common, helperVersion: "0.1.0" };
    const content = `#!/bin/sh
[ "$1" = --hello ] || exit 1
[ -z "$PORACODE_PAIRING_TOKEN" ] || exit 2
echo '${JSON.stringify(hello)}'
`;
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content, { mode: 0o755 });
    const record = {
      sha256: createHash("sha256").update(content).digest("hex"),
      bytes: Buffer.byteLength(content),
    };
    writeFileSync(
      join(path, "..", "..", "manifest.json"),
      JSON.stringify({ ...hello, targets: [target], artifacts: { [target]: record } }),
    );
  }
}

describe("desktop helper backend", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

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
    expect(env.PORACODE_HELPER_FALLBACK).toBe("missing");
    vi.stubEnv("PORACODE_HELPER_BACKEND", "rust");
    const forced = await resolveDesktopHelpers("absent", root, "blood");
    expect(forced.requested).toBe("rust");
    expect(forced.pinsHelperPaths()).toBe(true);
  });

  it.each([true, false])("preserves experimentalBuild=%s on fallback", (experimentalBuild) => {
    const backend = new DesktopHelperBackend("/resources", "blood", undefined, "missing", {
      requestedBackend: "blood",
      activeBackend: "rust",
      available: false,
      environmentOverride: false,
      frontendAvailable: false,
      experimentalBuild,
      helpers: [],
    });
    expect(backend.status().experimentalBuild).toBe(experimentalBuild);
  });

  it("reports installed helpers on a Rust launch without running them and freezes the choice for respawns", async () => {
    const root = resolve(mkdtempSync(join(tmpdir(), "helper-inventory-")));
    try {
      const paths = packagedPaths(root, process.platform, process.arch);
      for (const path of Object.values(paths)) {
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, "fixture");
        writeFileSync(join(path, "..", "..", "manifest.json"), "{}");
      }
      vi.stubEnv("PORACODE_HELPER_BACKEND", "rust");
      const backend = await resolveDesktopHelpers("absent", root, "blood");
      expect(backend.status()).toMatchObject({
        requestedBackend: "rust",
        activeBackend: "rust",
        available: true,
        environmentOverride: true,
      });
      const env: NodeJS.ProcessEnv = {
        PORACODE_HELPER_BACKEND: "blood",
        PORACODE_EXECD_PATH: paths.execd!,
      };
      backend.configure([], env);
      expect(env.PORACODE_HELPER_BACKEND).toBe("rust");
      expect(env.PORACODE_EXECD_PATH).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
    const complete = (names: readonly string[], arch = "x64") =>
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
              arch,
              platform,
            })),
          },
          paths: packagedPaths(root, platform, "x64") as Parameters<typeof completeSet>[0]["paths"],
        },
        root,
        platform,
        "x64",
      );
    expect(complete(slots)).toBe(true);
    expect(complete(slots, "arm64")).toBe(false);
    for (const slot of slots) expect(complete(slots.filter((name) => name !== slot))).toBe(false);
  });

  // The stand-in for the native verifier is a shell script.
  it.skipIf(process.platform === "win32")(
    "accepts only a complete verified set for this system",
    async () => {
      const root = resolve(mkdtempSync(join(tmpdir(), "helper-plan-")));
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
            arch: process.arch,
            platform: process.platform,
          })),
        };
        const hostd = join(root, "hostd");
        const reply = JSON.stringify({ status, paths });
        writeFileSync(hostd, `#!/bin/sh\ncat <<'EOF'\n${reply}\nEOF\n`, { mode: 0o755 });
        return (await resolveDesktopHelpers(hostd, root, "blood")).blood;
      };
      try {
        const paths = packagedPaths(root, process.platform, process.arch);
        vi.stubEnv("PORACODE_PAIRING_TOKEN", "private-marker");
        const signatures = vi
          .spyOn(programs, "verifyProgramSignatures")
          .mockResolvedValue(undefined);
        stagePrograms(paths);
        signatures.mockRejectedValueOnce(new Error("unsigned"));
        expect(await plan(paths)).toBe(false);
        expect(await plan(paths)).toBe(true);
        for (const slot of programs.programs) {
          const path = paths[slot]!;
          writeFileSync(path, "corrupt");
          expect(await plan(paths)).toBe(false);
          rmSync(path);
          expect(await plan(paths)).toBe(false);
          stagePrograms(paths);
        }
        const hostd = join(root, "hostd");
        const selected = await resolveDesktopHelpers(hostd, root + "/", "blood");
        const probe = vi.spyOn(programs, "verifyProgram");
        for (const [code, reason] of [
          ["ETIMEDOUT", "timeout"],
          ["EPERM", "invalid"],
        ]) {
          probe.mockRejectedValueOnce(Object.assign(new Error("private-marker"), { code }));
          const retired = await resolveDesktopHelpers(hostd, root, "blood");
          expect(retired.status()).toMatchObject({
            activeBackend: "rust",
            fallbackReason: reason,
            failedHelper: programs.programs[0],
          });
          expect(JSON.stringify(retired.status())).not.toContain("private-marker");
        }
        probe.mockRestore();
        expect(selected.hostd).toBe(paths.hostd);
        expect(selected.writer).toBe(paths["hostdb-writer"]);
        expect(selected.status().helpers).toHaveLength(slots.length + 4);
        const next = await resolveDesktopHelpers(hostd, root, "rust");
        expect(selected.status()).toMatchObject({ activeBackend: "blood", available: true });
        expect(next.status().activeBackend).toBe("rust");
        selected.fallback("initialization");
        expect(selected.status()).toMatchObject({
          activeBackend: "rust",
          fallbackReason: "initialization",
          helpers: [],
        });
        expect(await plan({ ...paths, credstore: paths.execd! })).toBe(false);
        expect(await plan({ ...paths, execd: join(root, "blood-helpers") })).toBe(false);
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
      poracode_helper_fallback: "timeout",
      poracode_desktop_helper_backend: "rust",
      poracode_helper_resources: "sibling",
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
