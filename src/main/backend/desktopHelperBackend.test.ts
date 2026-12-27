import { afterEach, describe, expect, it, vi } from "vitest";
import { join, resolve } from "node:path";
import { DesktopHelperBackend, resolveDesktopHelpers } from "./desktopHelperBackend";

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

  it("pins the CLI slots and supervisor discovery to the same set, clearing them together on fallback", () => {
    const paths = {
      execd: "root/execd",
      credstore: "root/credstore",
      "mcp-relay": "root/mcp",
      "git-helper": "root/git",
      "usage-scanner": "root/usage",
      relay: "root/relay",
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
    backend.fallback("credentials");
    expect(backend.pinsHelperPaths({})).toBe(true);
    backend.fallback("initialization");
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
