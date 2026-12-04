import { afterEach, describe, expect, it, vi } from "vitest";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  parseServerCliCommand,
  runCli,
  runDesktopCli,
  DESKTOP_CLI_INTEGRATION_VERSION,
} from "./cli";
import type { HostBuildIdentity } from "@/shared/hostControlProtocol";
import { queryCompletion, renderCompletion } from "../../packages/poracode-cli/lib/completion.mjs";
import { parseAdminCli, buildAdminCommand } from "./cliAdmin";
import { serverConfigFileSchema, SERVER_LOG_LEVELS } from "./serverConfig";
import { REMOTE_STANDARD_SCOPES } from "@/shared/remote/protocol/core";
import * as cliProfiles from "./cliProfileNamespace";

describe("desktop packaged CLI entry", () => {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  const build: HostBuildIdentity = {
    version: "2.0.0-captured",
    sourceRevision: null,
    root: resolve(__dirname, ".."),
    layoutKind: "prefix",
    entrypointSha256: "a".repeat(64),
  };
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
  });

  it("reports the captured build version without rereading mutable package metadata", () => {
    process.argv = ["electron", "bootstrap.mjs", "--version"];
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    runDesktopCli({ formatVersion: DESKTOP_CLI_INTEGRATION_VERSION, build });
    expect(output).toHaveBeenCalledExactlyOnceWith("2.0.0-captured\n");
  });

  it("refuses unsupported context versions and mismatched roots before dispatch", () => {
    process.argv = ["electron", "bootstrap.mjs", "--version"];
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    for (const input of [
      { formatVersion: 0, build },
      { formatVersion: 2, build },
      { formatVersion: 1, build, unknown: true },
      { formatVersion: 1, build: { ...build, root: resolve(__dirname, "other") } },
      { formatVersion: 1, build: { ...build, root: "relative" } },
      { formatVersion: 1, build: { ...build, layoutKind: "checkout" } },
      { formatVersion: 1, build: { ...build, entrypointSha256: null } },
    ])
      expect(() => runDesktopCli(input)).toThrow(Error);
    expect(output).not.toHaveBeenCalled();
  });

  it("refuses standalone upgrades before effects with actionable native runtime guidance", () => {
    process.argv = [
      "electron",
      "bootstrap.mjs",
      "upgrade",
      "--from",
      "owned-fixture.tar.gz",
      "--json",
    ];
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    runDesktopCli({ formatVersion: 1, build });
    expect(process.exitCode).toBe(1);
    expect(output.mock.calls.map(([value]) => String(value)).join("")).toContain("native Node.js");
  });

  it("directs desktop up users to the desktop's remote access settings", () => {
    process.argv = ["electron", "bootstrap.mjs", "up"];
    const output = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    runDesktopCli({ formatVersion: 1, build });
    expect(process.exitCode).toBe(1);
    expect(output.mock.calls.map(([value]) => String(value)).join("")).toContain("Remote access");
  });

  it.each([
    ["2.0.0-nightly.202611100001", ".poracode"],
    ["2.0.0", ".poracode-nightly"],
  ])(
    "refuses the other channel's default profile for desktop build %s",
    (version, otherProfile) => {
      vi.stubEnv("PORACODE_BASE_DIR", "");
      process.argv = [
        "electron",
        "bootstrap.mjs",
        "--base-dir",
        join(homedir(), otherProfile),
        "configure",
        "--port",
        "1234",
      ];
      const output = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      runDesktopCli({ formatVersion: 1, build: { ...build, version } });
      expect(process.exitCode).toBe(1);
      expect(output.mock.calls.map(([value]) => String(value)).join("")).toContain(
        "other channel's default profile",
      );
    },
  );
});

describe("standalone completion routing", () => {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  afterEach(() => {
    vi.restoreAllMocks();
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
  });
  it.each([["bash"], ["--json"], ["--help"], ["--query", "1", "--current=", "--", "--base-dir"]])(
    "handles completion before profile extraction or runtime startup (%j)",
    (...args) => {
      process.argv = ["node", "server.cjs", "completion", ...args];
      const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      runCli();
      expect(output).toHaveBeenCalledExactlyOnceWith(renderCompletion(args));
    },
  );

  it.each([["--version"], ["--help"]])(
    "answers %j without reading damaged profile metadata",
    (...args) => {
      process.argv = ["node", "server.cjs", ...args];
      const resolveProfile = vi
        .spyOn(cliProfiles, "defaultCliProfileNamespace")
        .mockImplementation(() => {
          throw new Error("future profile record");
        });
      vi.spyOn(process.stdout, "write").mockReturnValue(true);
      vi.spyOn(process.stderr, "write").mockReturnValue(true);
      runCli();
      expect(resolveProfile).not.toHaveBeenCalled();
    },
  );

  it("shares canonical pairing scopes and configuration enum values with existing command validators", () => {
    expect(queryCompletion(["pairings", "create", "--scope"], "").candidates).toEqual(
      REMOTE_STANDARD_SCOPES,
    );
    expect(queryCompletion(["configure", "--log-level"], "").candidates).toEqual(SERVER_LOG_LEVELS);
    expect([...queryCompletion(["configure", "--unset"], "").candidates].sort()).toEqual(
      [...serverConfigFileSchema.keyof().options].sort(),
    );
    for (const scope of queryCompletion(["pairings", "create", "--scope"], "").candidates)
      expect(
        buildAdminCommand(parseAdminCli(["pairings", "create", "--scope", scope])),
      ).toMatchObject({ scopes: [scope] });
    for (const bindMode of queryCompletion(["configure", "--bind-mode"], "").candidates)
      expect(serverConfigFileSchema.parse({ bindMode }).bindMode).toBe(bindMode);
    for (const logLevel of queryCompletion(["configure", "--log-level"], "").candidates)
      expect(serverConfigFileSchema.parse({ logLevel }).logLevel).toBe(logLevel);
    for (const field of queryCompletion(["configure", "--unset"], "").candidates)
      expect(serverConfigFileSchema.keyof().parse(field)).toBe(field);
  });

  it("does not suggest inline arguments for command parsers that reject them", () => {
    expect(queryCompletion(["serve"], "--config=private").mode).toBe("none");
    expect(() => parseServerCliCommand(["serve", "--config=private"])).toThrow(Error);
    expect(queryCompletion(["service", "start"], "--prefix=private").mode).toBe("none");
    expect(() => parseServerCliCommand(["service", "start", "--prefix=private"])).toThrow(Error);
    expect(queryCompletion(["mcp", "add", "exact-id"], "--config-file=private").mode).toBe("files");
    expect(
      parseAdminCli(["mcp", "add", "exact-id", "--config-file=private"]).values["config-file"],
    ).toBe("private");
  });
});
