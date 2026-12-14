import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tryResolveRelayBinary } from "./rustRelayBinary";

const originalDirectory = process.cwd();
const cleanups: Array<() => void> = [];

afterEach(() => {
  process.chdir(originalDirectory);
  delete process.env.PORACODE_RELAY_BIN;
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function temporaryDirectory(): string {
  // macOS resolves /var to /private/var in process.cwd(); canonicalize so the
  // expected candidate paths match the resolver's resolve() output.
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "poracode-relay-binary-")));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function binaryName(): string {
  return process.platform === "win32" ? "poracode-relay.exe" : "poracode-relay";
}

function stagedTargetId(): string {
  if (process.platform === "darwin") return "darwin-universal";
  return `${process.platform}-${process.arch}`;
}

/** Create an executable-looking file at `root/segments/.../poracode-relay`. */
function stageBinary(root: string, ...segments: string[]): string {
  const path = join(root, ...segments, binaryName());
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  return path;
}

function useWorkingDirectory(directory: string): void {
  process.chdir(directory);
}

describe("tryResolveRelayBinary", () => {
  it("uses an existing PORACODE_RELAY_BIN override", () => {
    const root = temporaryDirectory();
    const override = stageBinary(root, "custom");
    process.env.PORACODE_RELAY_BIN = override;

    expect(tryResolveRelayBinary()).toBe(override);
  });

  it("fails closed when PORACODE_RELAY_BIN points at a missing file", () => {
    const root = temporaryDirectory();
    useWorkingDirectory(root);
    stageBinary(root, "native", "target", "debug");
    process.env.PORACODE_RELAY_BIN = join(root, "missing");

    expect(tryResolveRelayBinary()).toBeUndefined();
  });

  it("resolves the cargo debug build only from the source tree", () => {
    const root = temporaryDirectory();
    useWorkingDirectory(root);
    const binary = stageBinary(root, "native", "target", "debug");
    expect(tryResolveRelayBinary(join(temporaryDirectory(), "lib"))).toBeUndefined();
    mkdirSync(join(root, "native", "relay-server"));
    writeFileSync(join(root, "native", "relay-server", "Cargo.toml"), "");

    expect(tryResolveRelayBinary(join(root, "dist", "main"))).toBe(binary);
  });

  it("resolves a staged resources/relay artifact", () => {
    const root = temporaryDirectory();
    useWorkingDirectory(root);
    const binary = stageBinary(root, "resources", "relay", stagedTargetId());

    expect(tryResolveRelayBinary(join(root, "dist", "main"))).toBe(binary);
  });

  it("resolves a packaged relay under process.resourcesPath", () => {
    const root = temporaryDirectory();
    const resources = temporaryDirectory();
    useWorkingDirectory(root);
    const binary = stageBinary(resources, "relay", stagedTargetId());
    Object.defineProperty(process, "resourcesPath", {
      configurable: true,
      writable: true,
      value: resources,
    });
    cleanups.push(() => Reflect.deleteProperty(process, "resourcesPath"));

    expect(tryResolveRelayBinary(join(root, "dist", "main"))).toBe(binary);
  });

  it("returns undefined when no relay binary is available", () => {
    const root = temporaryDirectory();
    useWorkingDirectory(root);
    // The install-root candidates still include this source checkout, so a
    // staged repo artifact would legitimately win from any working directory.
    const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
    const repoStaged = join(repoRoot, "resources", "relay", stagedTargetId(), binaryName());

    expect(tryResolveRelayBinary()).toBe(existsSync(repoStaged) ? repoStaged : undefined);
  });
});
