import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CREDSTORE_BIN_ENV, tryResolveCredStoreBinary } from "./rustCredStore";

const fakeInstall = vi.hoisted(() => ({ root: "" }));

// Keep the checkout's staged helper out of the probe so the test proves the
// install-root fallback instead of resolving the repo artifact.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (candidate: string) => {
      if (!candidate.includes(`resources/credstore`)) return actual.existsSync(candidate);
      return fakeInstall.root !== "" && candidate.startsWith(fakeInstall.root)
        ? actual.existsSync(candidate)
        : false;
    },
  };
});

const platformDir =
  process.platform === "darwin" ? "darwin-universal" : `${process.platform}-${process.arch}`;
const fileName = process.platform === "win32" ? "poracode-credstore.exe" : "poracode-credstore";

const temporaryRoots: string[] = [];

afterEach(() => {
  fakeInstall.root = "";
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("credstore helper resolution", () => {
  it("walks bundled-Node install-root ancestors for a staged helper", () => {
    // Standalone server tarball layout: <root>/runtime/node plus
    // <root>/resources/credstore/<target>. A launch from any cwd must find the
    // helper beside the install root, not relative to the working directory.
    const root = mkdtempSync(join(tmpdir(), "poracode-credstore-"));
    temporaryRoots.push(root);
    fakeInstall.root = root;
    const binary = join(root, "resources", "credstore", platformDir, fileName);
    mkdirSync(join(root, "resources", "credstore", platformDir), { recursive: true });
    writeFileSync(binary, "");

    const previousExecPath = process.execPath;
    const previousEnv = process.env[CREDSTORE_BIN_ENV];
    delete process.env[CREDSTORE_BIN_ENV];
    process.execPath = join(root, "runtime", "node");
    try {
      expect(tryResolveCredStoreBinary()).toBe(binary);
    } finally {
      process.execPath = previousExecPath;
      if (previousEnv === undefined) delete process.env[CREDSTORE_BIN_ENV];
      else process.env[CREDSTORE_BIN_ENV] = previousEnv;
    }
  });
});
