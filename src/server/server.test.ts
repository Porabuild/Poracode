import * as selection from "@/shared/native/bloodPlan";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readServerInvocation,
  releaseMigrations,
  releaseProgram,
  resolveReleaseProgram,
  takeBaseDir,
} from "./server";
import { resolveRunningBuildIdentity } from "./serverBuildIdentity";
import { resolveServerInstallLayout } from "./serverInstallLayout";
import { assertChannelProfile, defaultServerProfile } from "./serverProfile";

let release: string;
beforeEach(() => {
  release = realpathSync.native(mkdtempSync(join(tmpdir(), "poracode-server-entry-")));
  mkdirSync(join(release, "lib"));
  mkdirSync(join(release, "resources"));
  writeFileSync(join(release, "package.json"), JSON.stringify({ version: "2.1.0" }));
  writeFileSync(join(release, "lib", "server.cjs"), "entry");
});
afterEach(() => rmSync(release, { recursive: true, force: true }));

function file(...parts: string[]): string {
  const path = join(release, ...parts);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  return path;
}

describe("server invocation", () => {
  it.each([
    [[], {}],
    [["serve"], {}],
    [["serve", "--no-open", "--port", "0"], { open: false, port: 0 }],
    [["--config", "/etc/server.json"], { config: "/etc/server.json" }],
  ])("runs the host for %j", (args, options) => {
    expect(readServerInvocation(args)).toEqual({ kind: "serve", options });
  });

  it("reads the profile that the Windows launcher of earlier releases names", () => {
    // native/server-service-launcher: node lib/server.cjs --base-dir PROFILE serve [--config FILE]
    expect(takeBaseDir(["--base-dir", "/profile", "serve"])).toEqual({
      baseDir: "/profile",
      args: ["serve"],
    });
    const configured = takeBaseDir(["--base-dir", "/profile", "serve", "--config", "/c.json"]);
    expect(readServerInvocation(configured.args)).toEqual({
      kind: "serve",
      options: { config: "/c.json" },
    });
    expect(takeBaseDir(["serve", "--base-dir"])).toEqual({ args: ["serve", "--base-dir"] });
    expect(takeBaseDir([])).toEqual({ args: [] });
  });

  it("answers the two questions of the SSH runtime", () => {
    expect(readServerInvocation(["pair", "--json"])).toEqual({ kind: "pair" });
    expect(readServerInvocation(["status", "--json"])).toEqual({ kind: "status" });
  });

  it("adds the migrations of the release for upgraders of earlier releases", () => {
    expect(readServerInvocation(["doctor", "--json"])).toEqual({ kind: "doctor" });
    const { latestSchemaVersion, registry } = releaseMigrations();
    const versions = registry.map((entry) => entry.version);
    // An upgrader refuses anything but a rising list that ends at the latest.
    expect(versions).toEqual([...new Set(versions)].toSorted((a, b) => a - b));
    expect(versions.at(-1)).toBe(latestSchemaVersion);
    for (const entry of registry) {
      expect(Object.keys(entry)).toEqual(["version", "name", "rollback"]);
      expect(["rollback-compatible", "forward-only"]).toContain(entry.rollback);
    }
  });

  it.each([
    ["doctor"],
    ["status", "--details", "--json"],
    ["pair"],
    ["stop", "--if-pid", "7"],
    ["serve", "--open"],
    ["serve", "--port", "none"],
    ["serve", "--help"],
    ["--version"],
    ["-p", "hello"],
  ])("leaves %j to the program", (...args) => {
    expect(readServerInvocation(args)).toEqual({ kind: "program" });
  });
});

describe("program of a release", () => {
  it.each([
    ["darwin", "arm64", "darwin-universal", "poracode-cli", "poracode"],
    ["linux", "x64", "linux-x64", "poracode-cli", "poracode"],
    ["linux", "arm64", "linux-arm64", "poracode-cli", "poracode"],
    ["win32", "arm64", "win32-x64", "poracode-cli.exe", "poracode.exe"],
  ] as const)("finds it on %s %s", (platform, arch, target, staged, installed) => {
    const lib = join(release, "lib");
    expect(resolveReleaseProgram(lib, platform, arch)).toBeUndefined();
    const resource = file("resources", "cli", target, staged);
    expect(resolveReleaseProgram(lib, platform, arch)).toBe(resource);
    const own = file("bin", installed);
    expect(resolveReleaseProgram(lib, platform, arch)).toBe(own);
  });
});

it("publishes the build an upgrader compares", () => {
  writeFileSync(join(release, "server-artifact.json"), JSON.stringify({ sourceRevision: "abc" }));
  const layout = resolveServerInstallLayout({ libDir: join(release, "lib") });
  expect(resolveRunningBuildIdentity(layout)).toEqual({
    version: "2.1.0",
    sourceRevision: "abc",
    entrypointSha256: createHash("sha256").update("entry").digest("hex"),
    root: release,
    layoutKind: "prefix",
  });
});

describe("profile of a release", () => {
  const nightly = "2.1.0-nightly.202612290000";
  it("keeps the channels apart", () => {
    const stable = defaultServerProfile("2.1.0", release);
    const other = defaultServerProfile(nightly, release);
    expect(stable).not.toBe(other);
    expect(defaultServerProfile("2.1.0-beta.1", release)).toBe(stable);
    expect(() => assertChannelProfile("2.1.0", stable, release)).not.toThrow();
    expect(() => assertChannelProfile("2.1.0", join(release, "own"), release)).not.toThrow();
    expect(() => assertChannelProfile("2.1.0", other, release)).toThrow("the other channel");
    expect(() => assertChannelProfile(nightly, stable, release)).toThrow("the other channel");
    expect(() => assertChannelProfile("unknown", other, release)).not.toThrow();
  });
});

describe("releaseProgram", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  it("stops a Rust-only bin/poracode from handing the same command back to server.cjs", async () => {
    const program = file("bin", process.platform === "win32" ? "poracode.exe" : "poracode");
    const lib = join(release, "lib");
    const profile = join(release, "profile");
    vi.stubEnv("PORACODE_HELPER_BACKEND", "rust");
    vi.stubEnv("poracode_server_delegated", "0");
    const first = await releaseProgram("host", profile, lib);
    expect(first.env.poracode_server_delegated).toBeUndefined();
    expect(first.env.PORACODE_SERVER_DELEGATED).toBe("1");
    expect(first.path).toBe(program);
    vi.stubEnv("PORACODE_SERVER_DELEGATED", first.env.PORACODE_SERVER_DELEGATED);
    await expect(releaseProgram("host", profile, lib)).rejects.toThrow("delegated");
    expect(readServerInvocation(["status", "--json"])).toEqual({ kind: "status" });
  });

  it.each([
    ["rust", "cli"],
    ["blood", "cli"],
    ["rust", "host"],
    ["blood", "host"],
  ] as const)(
    "pins %s and preserves credentials for the %s environment",
    async (backend, target) => {
      const program = file("bin", process.platform === "win32" ? "poracode.exe" : "poracode");
      const keep = {
        OPENAI_API_KEY: "provider",
        GEMINI_API_KEY: "key",
        GH_TOKEN: "gh",
        NPM_TOKEN: "npm",
        AWS_SECRET_ACCESS_KEY: "aws",
        PORACODE_REMOTE_ACCESS_PAIRING_APP_URL: "https://pair.example",
        PORACODE_SECRET_STORAGE_KEY: "operator",
        PORACODE_REMOTE_RELAY_SECRET: "configured",
      };
      for (const [key, value] of Object.entries(keep)) vi.stubEnv(key, value);
      vi.stubEnv("PORACODE_HELPER_BACKEND", backend);
      vi.stubEnv("PORACODE_HOSTD_BIN", process.execPath);
      vi.stubEnv("PORACODE_HELPER_FALLBACK", "credentials");
      vi.stubEnv("poracode_helper_fallback", "timeout");
      vi.stubEnv("poracode_cli_bin", "old");
      vi.stubEnv("poracode_hook_bin", "old");
      vi.stubEnv("poracode_pairing_token", "private-marker");
      vi.stubEnv("PORACODE_HOOK_SECRET", "private-marker");
      const paths = {
        cli: "blood/cli",
        hostd: "blood/hostd",
        execd: "execd",
        credstore: "credstore",
        "mcp-relay": "mcp",
        "git-helper": "git",
        "usage-scanner": "scan",
        hook: "hook",
        "chrome-native-host": "chrome",
        relay: "relay",
      };
      const verify = vi.spyOn(selection, "verifiedBloodPlan").mockResolvedValue({ paths });
      const result = await releaseProgram(target, join(release, "profile"), join(release, "lib"));
      expect(result.env).toMatchObject(keep);
      expect(result.env.PORACODE_HELPER_FALLBACK).toBeUndefined();
      expect(result.env.poracode_helper_fallback).toBeUndefined();
      expect(result.env.poracode_cli_bin).toBeUndefined();
      expect(result.env.poracode_pairing_token).toBeUndefined();
      expect(result.env.PORACODE_HOOK_SECRET).toBeUndefined();
      const selected = backend === "blood" ? paths : undefined;
      expect(verify).toHaveBeenCalledTimes(selected ? 1 : 0);
      expect(result.path).toBe(selected?.cli ?? program);
      expect(result.env.PORACODE_EXECD_BIN).toBe(selected?.execd);
      const doctor = target === "cli" ? selected : undefined;
      expect(result.env.PORACODE_HOSTD_BIN).toBe(doctor?.hostd);
      expect(result.env.PORACODE_CLI_BIN).toBe(doctor?.cli);
      expect(result.env.PORACODE_HOOK_BIN).toBe(doctor?.hook);
      expect(result.env.poracode_hook_bin).toBeUndefined();
    },
  );
});
