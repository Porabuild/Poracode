import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readServerInvocation,
  releaseMigrations,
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
