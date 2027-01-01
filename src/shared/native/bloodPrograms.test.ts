import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { bloodRequested, verifiedBloodPlan, applyBloodPlanEnv } from "./bloodPlan";
import { tryResolveChromeNativeHostBinary } from "@/shared/host/browser/external/chromeNativeHost";
import {
  resolveHostDbWriterBinary,
  tryResolveHostDbWriterBinary,
} from "@/shared/host/db/rustWriter";
import {
  bundledCredStoreBinary,
  CREDSTORE_BIN_ENV,
  resolveCredStoreBinary,
  tryResolveCredStoreBinary,
} from "@/shared/hostOwnership/rustCredStore";
import { tryResolveHostdBinary } from "./hostdBinary";
import {
  bloodBinaryPath,
  programs,
  specs,
  verifyProgramSignatures,
  verifyProgram,
} from "./bloodPrograms";

afterEach(() => vi.unstubAllEnvs());

it("requires platform signatures only on macOS", async () => {
  const root = mkdtempSync(join(tmpdir(), "blood-signatures-"));
  try {
    const unsigned = join(root, "unsigned.exe");
    writeFileSync(unsigned, "unsigned");
    const accepted = await verifyProgramSignatures([unsigned]).then(
      () => true,
      () => false,
    );
    expect(accepted).toBe(process.platform !== "darwin");
    await expect(
      verifyProgramSignatures([process.platform === "darwin" ? "/usr/bin/true" : process.execPath]),
    ).resolves.toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps pinned Windows services on Rust despite both opt-ins", () => {
  const root = mkdtempSync(join(tmpdir(), "blood-service-"));
  try {
    writeFileSync(join(root, "settings.json"), JSON.stringify({ bloodHelpersBackend: "blood" }));
    vi.stubEnv("PORACODE_HELPER_BACKEND", "blood");
    vi.stubEnv("PORACODE_PINNED_SERVICE_V2", "1");
    expect(bloodRequested(root)).toBe(false);
    vi.stubEnv("PORACODE_HELPER_BACKEND", undefined);
    expect(bloodRequested(root)).toBe(false);
    vi.stubEnv("PORACODE_PINNED_SERVICE_V2", undefined);
    expect(bloodRequested(root)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("clears mixed-case CLI-only paths from ordinary host launches", () => {
  const env: NodeJS.ProcessEnv = {
    poracode_helper_resources: "old",
    PORACODE_HELPER_FALLBACK: "invalid",
    Poracode_Computer_Use_Helper_Root: "old",
  };
  for (const key of [
    "HOSTD",
    "HOSTDB_WRITER",
    "CLI",
    "HOOK",
    "CHROME_NATIVE_HOST",
    "COMPUTER_USE_HELPER",
  ])
    env["poracode_" + key + "_bin"] = "old";
  applyBloodPlanEnv(env, "host", undefined, undefined);
  expect(env).toEqual({});
});

it("refuses a linked resources root even with a trailing separator", async () => {
  const root = mkdtempSync(join(tmpdir(), "blood-root-"));
  try {
    const link = join(root, "alias");
    symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
    expect(await verifiedBloodPlan("unused", link + "/")).toEqual({ failure: "invalid" });
    await expect(verifyProgram(link + "/", "cli")).rejects.toThrow("Invalid Blood program");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("accepts normalized root spelling and reaches the target directory check", async () => {
  const root = mkdtempSync(join(tmpdir(), "blood-path-"));
  try {
    const file = bloodBinaryPath(root, "cli");
    mkdirSync(dirname(file), { recursive: true });
    const manifest = join(dirname(dirname(file)), "manifest.json");
    for (const input of [root + "/", root.replaceAll("\\", "/") + "/"]) {
      await expect(verifyProgram(input, "cli")).rejects.toMatchObject({
        code: "ENOENT",
        path: manifest,
      });
      expect(await verifiedBloodPlan("unused", input)).toEqual({ failure: "missing" });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const crates = {
  hostd: "hostd",
  "hostdb-writer": "hostdb-writer",
  "computer-use": "computer-use-helper",
  cli: "poracode-cli",
};
it.each(programs)("pins the %s handshake to the corresponding Cargo version", (slot) => {
  const cargo = readFileSync(join("native", crates[slot], "Cargo.toml"), "utf8");
  const source = /^version\.workspace\s*=\s*true/mu.test(cargo)
    ? readFileSync("native/Cargo.toml", "utf8").split("[workspace.package]")[1]!
    : cargo;
  expect(specs[slot].version).toBe(/^version\s*=\s*"([^"]+)"/mu.exec(source)?.[1]);
});

it("never uses a staged Blood host as the native plan verifier or fallback", () => {
  const root = mkdtempSync(join(tmpdir(), "blood-verifier-"));
  try {
    const file = bloodBinaryPath(root, "hostd");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "not a verifier");
    vi.stubEnv("PORACODE_HOSTD_BIN", file);
    expect(tryResolveHostdBinary()).not.toBe(file);
    vi.stubEnv("PORACODE_HOSTD_BIN", process.execPath);
    expect(tryResolveHostdBinary()).toBe(process.execPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("ignores inherited Blood binaries while keeping explicit selections and developer paths", () => {
  const root = mkdtempSync(join(tmpdir(), "blood-resolvers-"));
  const previous = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  const target =
    process.platform === "darwin" ? "darwin-universal" : `${process.platform}-${process.arch}`;
  const suffix = process.platform === "win32" ? ".exe" : "";
  function stage(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "fixture");
    return path;
  }
  try {
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: root });
    vi.stubEnv("CARGO_TARGET_DIR", root);
    const credstore = stage(bundledCredStoreBinary(root));
    const chrome = stage(
      join(root, "chrome-native-host", target, "poracode-chrome-native-host" + suffix),
    );
    const writer = stage(join(root, "debug", "poracode-hostdb-writer" + suffix));
    const selected = stage(bloodBinaryPath(root, "credstore"));
    vi.stubEnv(CREDSTORE_BIN_ENV, selected);
    vi.stubEnv(
      "PORACODE_CHROME_NATIVE_HOST_BIN",
      stage(bloodBinaryPath(root, "chrome-native-host")),
    );
    vi.stubEnv("PORACODE_HOSTDB_WRITER_BIN", stage(bloodBinaryPath(root, "hostdb-writer")));

    expect(tryResolveCredStoreBinary()).toBe(credstore);
    expect(resolveCredStoreBinary()).toBe(credstore);
    expect(tryResolveCredStoreBinary({ binaryPath: selected })).toBe(selected);
    expect(resolveCredStoreBinary({ binaryPath: selected })).toBe(selected);
    expect(tryResolveChromeNativeHostBinary()).toBe(chrome);
    expect(tryResolveHostDbWriterBinary()).toBe(writer);
    expect(resolveHostDbWriterBinary({ resetCache: true })).toBe(writer);

    const dev = stage(join(root, "dev-helper"));
    vi.stubEnv(CREDSTORE_BIN_ENV, dev);
    vi.stubEnv("PORACODE_CHROME_NATIVE_HOST_BIN", dev);
    vi.stubEnv("PORACODE_HOSTDB_WRITER_BIN", dev);
    expect(tryResolveCredStoreBinary()).toBe(dev);
    expect(resolveCredStoreBinary()).toBe(dev);
    expect(tryResolveChromeNativeHostBinary()).toBe(dev);
    expect(tryResolveHostDbWriterBinary()).toBe(dev);
    expect(resolveHostDbWriterBinary({ resetCache: true })).toBe(dev);
  } finally {
    if (previous) Object.defineProperty(process, "resourcesPath", previous);
    else Reflect.deleteProperty(process, "resourcesPath");
    rmSync(root, { recursive: true, force: true });
  }
});

it("skips an undefined spelling when resolving a mixed-case backend choice", () => {
  const env: NodeJS.ProcessEnv = {
    PORACODE_HELPER_BACKEND: undefined,
    poracode_helper_backend: "blood",
  };
  applyBloodPlanEnv(env, "host", undefined, undefined);
  expect(env).toEqual({ PORACODE_HELPER_BACKEND: "blood" });
});

it.each(["rust", "blood"])(
  "canonicalizes a lowercase %s override from a copied Windows environment",
  (backend) => {
    const env: NodeJS.ProcessEnv = {
      poracode_helper_backend: backend,
      poracode_execd_path: "stale",
    };
    applyBloodPlanEnv(env, "host", undefined, undefined);
    expect(env).toEqual({ PORACODE_HELPER_BACKEND: backend });
  },
);

it("retains a lowercase pinned-service flag and gives it precedence over Blood", () => {
  const env: NodeJS.ProcessEnv = {
    poracode_helper_backend: "blood",
    poracode_pinned_service_v2: "1",
  };
  applyBloodPlanEnv(env, "cli", undefined, undefined);
  expect(env).toEqual({ PORACODE_HELPER_BACKEND: "rust", PORACODE_PINNED_SERVICE_V2: "1" });
});

it.each(["host", "cli"] as const)(
  "removes inherited Blood paths on an unpinned %s launch",
  (target) => {
    const env: NodeJS.ProcessEnv = {
      poracode_execd_bin: "/dev/execd",
      PORACODE_EXECD_PATH: "/resources/blood-helpers/execd/one",
      poracode_cli_bin: "C:\\Resources\\BLOOD-HELPERS\\cli\\two.exe",
      PORACODE_COMPUTER_USE_HELPER_ROOT: "/resources/blood-helpers/computer-use-helper",
      PORACODE_HOSTD_BIN: "/dev/hostd",
    };
    applyBloodPlanEnv(env, target, undefined, undefined);
    expect(env).toEqual({
      poracode_execd_bin: "/dev/execd",
      ...(target === "cli" ? { PORACODE_HOSTD_BIN: "/dev/hostd" } : {}),
    });
  },
);
