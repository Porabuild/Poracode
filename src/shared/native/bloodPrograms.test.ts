import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { bloodRequested, verifiedBloodPlan, applyBloodPlanEnv } from "./bloodPlan";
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
