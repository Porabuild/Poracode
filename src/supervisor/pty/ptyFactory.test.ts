import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnExecdPty as spawn } from "./execdPtySpawn";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  EXECD_SERVICE_HELPER_VERSION,
  EXECD_SERVICE_PROTOCOL_VERSION,
} from "@/shared/contracts/execd";
import { createSupervisorPtyFactory, resolveSupervisorExecdPath } from "./ptyFactory";
import type { ExecutorTerminalCallbacks, TerminalPtyFactoryWithCallbacks } from "./ptyFactory";
import type {
  ExecdTerminalAutoResponseFrame,
  ExecdTerminalOscFrame,
  ExecdTerminalStatusFrame,
} from "@/shared/contracts/execd";
import type { ExecdExecutorService } from "./execdExecutorService";
import type { IPty } from "./managedPty";

const native = vi.hoisted(() => vi.fn<(...args: unknown[]) => void>());
const execd = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());
const resolveExecdBinary = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => string | undefined>(() => undefined),
);
vi.mock("./execdPtySpawn", () => ({
  spawnExecdPty: vi.fn<typeof spawn>(),
  execdTargetForHost: (platform: string = process.platform, arch: string = process.arch) =>
    arch !== "x64" && arch !== "arm64"
      ? undefined
      : platform === "win32"
        ? arch === "arm64"
          ? "win32-arm64"
          : "win32-x64"
        : platform === "darwin"
          ? arch === "arm64"
            ? "darwin-arm64"
            : "darwin-x64"
          : platform === "linux"
            ? arch === "arm64"
              ? "linux-arm64"
              : "linux-x64"
            : undefined,
  resolveExecdBinaryPath: resolveExecdBinary,
}));
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const originalArch = Object.getOwnPropertyDescriptor(process, "arch")!;
const roots: string[] = [];
beforeEach(() => {
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  Object.defineProperty(process, "arch", { configurable: true, value: "x64" });
  vi.stubEnv("PORACODE_WSL_HELPERS_DIR", "");
  vi.stubEnv("PORACODE_EXECD_BIN", "");
});
afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform);
  Object.defineProperty(process, "arch", originalArch);
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  mkdirSync("tmp", { recursive: true });
  const root = mkdtempSync(join(realpathSync.native("tmp"), "controlled-pty-assets-"));
  roots.push(root);
  const resourcesDirectory = join(root, "resources");
  const bundleDirectory = join(root, "lib");
  const helperDirectory = join(resourcesDirectory, "pty-job-owner", "win32-x64");
  mkdirSync(helperDirectory, { recursive: true });
  mkdirSync(bundleDirectory);
  writeFileSync(join(bundleDirectory, "ptyBroker.cjs"), "// Non-executable admission fixture.");
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x00004550, 64);
  bytes.writeUInt16LE(0x8664, 68);
  bytes.writeUInt16LE(240, 84);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt16LE(2, 156);
  const helperPath = join(helperDirectory, "pty-job-owner-v1.exe");
  writeFileSync(helperPath, bytes);
  const manifestPath = join(resourcesDirectory, "pty-job-owner", "manifest.json");
  const manifest = {
    formatVersion: 1,
    protocolVersion: 1,
    helperVersion: "1.0.0",
    sourceSha256: "a".repeat(64),
    targets: {
      "win32-x64": {
        relativePath: "win32-x64/pty-job-owner-v1.exe",
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    },
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const operationId = randomUUID();
  const execution = {
    operationId,
    executionGenerationId: operationId,
    operationSeq: 1,
    leaseId: randomUUID(),
    scopeKey: "thread",
  };
  const service = { selected: false, openPty: execd } as unknown as ExecdExecutorService;
  const rawFactory = createSupervisorPtyFactory({ resourcesDirectory, bundleDirectory }, service);
  const factory: TerminalPtyFactoryWithCallbacks = (
    command,
    args,
    options,
    location,
    controlled,
    executionId,
    terminal,
  ) => rawFactory(command, args, options, location, controlled, executionId ?? execution, terminal);
  const location = { kind: "windows" as const, path: root };
  const options = { name: "xterm-color", cols: 80, rows: 24, cwd: root, env: {} };
  return {
    root,
    resourcesDirectory,
    bundleDirectory,
    manifestPath,
    manifest,
    helperPath,
    factory,
    location,
    options,
    execution,
    service,
  };
}

function stageExecd(f: ReturnType<typeof fixture>, arch: "x64" | "arm64" = "x64") {
  const target = arch === "arm64" ? "win32-arm64" : "win32-x64";
  const directory = join(f.resourcesDirectory, "execd", target);
  mkdirSync(directory, { recursive: true });
  const bytes = readFileSync(f.helperPath);
  bytes.writeUInt16LE(arch === "arm64" ? 0xaa64 : 0x8664, 68);
  const executorPath = join(directory, "execd-v1.exe");
  writeFileSync(executorPath, bytes);
  const manifestPath = join(f.resourcesDirectory, "execd", "manifest.json");
  const manifest = {
    formatVersion: 1,
    protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
    helperVersion: EXECD_SERVICE_HELPER_VERSION,
    sourceSha256: "b".repeat(64),
    targets: {
      [target]: {
        relativePath: `${target}/execd-v1.exe`,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    },
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return { executorPath, manifestPath, manifest };
}

function stagePosixExecd(
  f: ReturnType<typeof fixture>,
  platform: "darwin" | "linux" = "darwin",
  arch: "x64" | "arm64" = "x64",
) {
  const target = `${platform}-${arch}`;
  const directory = join(f.resourcesDirectory, "execd", target);
  mkdirSync(directory, { recursive: true });
  const bytes = readFileSync(f.helperPath);
  const executorPath = join(directory, "execd-v1");
  writeFileSync(executorPath, bytes);
  const manifestPath = join(f.resourcesDirectory, "execd", "manifest.json");
  const manifest = {
    formatVersion: 1,
    protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
    helperVersion: EXECD_SERVICE_HELPER_VERSION,
    sourceSha256: "b".repeat(64),
    targets: {
      [target]: {
        relativePath: `${target}/execd-v1`,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    },
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return { executorPath, manifestPath, manifest, target };
}

it("keeps ordinary threads and shells on the existing direct spawn with no asset read", () => {
  const direct = {} as IPty;
  vi.mocked(spawn).mockReturnValueOnce(direct);
  const options = { cols: 80, rows: 24 };
  expect(
    createSupervisorPtyFactory()(
      "ordinary",
      ["arg"],
      options,
      { kind: "windows", path: "C:\\owned" },
      false,
    ),
  ).toBe(direct);
  expect(spawn).toHaveBeenCalledExactlyOnceWith("ordinary", ["arg"], options);
  expect(native).not.toHaveBeenCalled();
});

it("refuses a controlled native Windows execution when the executor is not configured", () => {
  const f = fixture();
  expect(() =>
    f.factory("selected-provider", ["selected-arg"], f.options, f.location, true),
  ).toThrow("not configured");
  expect(spawn).not.toHaveBeenCalled();
  expect(execd).not.toHaveBeenCalled();
});

it("uses an explicit PORACODE_EXECD_BIN override for every admission", () => {
  const f = fixture();
  vi.stubEnv("PORACODE_EXECD_BIN", f.helperPath);
  f.factory("first", [], f.options, f.location, true);
  f.factory("second", ["arg"], f.options, f.location, true);
  expect(execd).toHaveBeenNthCalledWith(1, "first", [], f.options, f.execution);
  expect(execd).toHaveBeenNthCalledWith(2, "second", ["arg"], f.options, f.execution);
});

it("forwards executor terminal rules and subscribes pre-extracted OSC on the selected handle", () => {
  const f = fixture();
  vi.stubEnv("PORACODE_EXECD_BIN", f.helperPath);
  const listeners: ((frame: ExecdTerminalOscFrame) => void)[] = [];
  const pty = {
    onOscEvent: (listener: (frame: ExecdTerminalOscFrame) => void) => {
      listeners.push(listener);
      return { dispose: () => {} };
    },
  } as unknown as IPty;
  const onOscEvent = vi.fn<(frame: ExecdTerminalOscFrame) => void>();
  const terminalRules: ExecutorTerminalCallbacks = {
    statusRules: [
      {
        id: "ready",
        status: "needs_reply",
        attention: "needs_reply",
        priority: 10,
        condition: "always",
        kind: "regex",
        pattern: "^ready-for-prompt",
      },
    ],
    autoResponseRules: [
      {
        id: "confirm",
        response: "yes\n",
        priority: 5,
        condition: "needs_reply",
        kind: "substring",
        pattern: "ready-for-prompt",
      },
    ],
    onOscEvent,
    onTerminalStatus: vi.fn<(frame: ExecdTerminalStatusFrame) => void>(),
    onTerminalAutoResponse: vi.fn<(frame: ExecdTerminalAutoResponseFrame) => void>(),
  };
  execd.mockReturnValueOnce(pty);

  expect(f.factory("selected", [], f.options, f.location, true, f.execution, terminalRules)).toBe(
    pty,
  );
  expect(execd).toHaveBeenCalledExactlyOnceWith(
    "selected",
    [],
    f.options,
    f.execution,
    terminalRules,
  );
  expect(listeners).toHaveLength(1);

  const frame = { type: "terminal-osc" } as ExecdTerminalOscFrame;
  listeners[0]?.(frame);
  expect(onOscEvent).toHaveBeenCalledExactlyOnceWith(frame);
});

it("leaves an executor handle without pre-extracted OSC unsubscribed", () => {
  const f = fixture();
  vi.stubEnv("PORACODE_EXECD_BIN", f.helperPath);
  const pty = {} as IPty;
  execd.mockReturnValueOnce(pty);
  expect(
    f.factory("selected", [], f.options, f.location, true, f.execution, {
      onOscEvent: vi.fn<(frame: ExecdTerminalOscFrame) => void>(),
    }),
  ).toBe(pty);
  expect(execd).toHaveBeenCalledExactlyOnceWith("selected", [], f.options, f.execution, {
    onOscEvent: expect.any(Function),
  });
});

it("refuses an executor without the supervisor-owned service and controlled identity", () => {
  const f = fixture();
  vi.stubEnv("PORACODE_EXECD_BIN", f.helperPath);
  expect(() =>
    createSupervisorPtyFactory({ resourcesDirectory: f.resourcesDirectory })(
      "selected",
      [],
      f.options,
      f.location,
      true,
    ),
  ).toThrow("authority was not established");
  expect(native).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(execd).not.toHaveBeenCalled();
});

it.each(["x64", "arm64"] as const)(
  "selects the validated staged execd for native Windows %s",
  (arch) => {
    const f = fixture();
    const staged = stageExecd(f, arch);
    Object.defineProperty(process, "arch", { configurable: true, value: arch });
    vi.stubEnv("PORACODE_WSL_HELPERS_DIR", join(f.root, "wrong-resources", "wsl-helpers"));
    f.factory("selected", ["arg"], f.options, f.location, true);
    expect(execd).toHaveBeenCalledExactlyOnceWith("selected", ["arg"], f.options, f.execution);
    expect(resolveSupervisorExecdPath({ resourcesDirectory: f.resourcesDirectory })).toBe(
      staged.executorPath,
    );
    expect(native).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  },
);

it("uses the owner resource root inferred from the configured helpers directory", () => {
  const f = fixture();
  const staged = stageExecd(f);
  vi.stubEnv("PORACODE_WSL_HELPERS_DIR", join(f.resourcesDirectory, "wsl-helpers"));
  createSupervisorPtyFactory({ bundleDirectory: f.bundleDirectory }, f.service)(
    "selected",
    [],
    f.options,
    f.location,
    true,
    f.execution,
  );
  expect(resolveSupervisorExecdPath()).toBe(staged.executorPath);
  expect(execd).toHaveBeenCalledExactlyOnceWith("selected", [], f.options, f.execution);
  expect(native).not.toHaveBeenCalled();
});

it.each(["missing", "directory", "empty"])(
  "selects a staged execd when the explicit binary override is %s",
  (kind) => {
    const f = fixture();
    const staged = stageExecd(f);
    vi.stubEnv(
      "PORACODE_EXECD_BIN",
      kind === "missing" ? join(f.root, "missing.exe") : kind === "directory" ? f.root : "",
    );
    f.factory("selected", [], f.options, f.location, true);
    expect(resolveSupervisorExecdPath({ resourcesDirectory: f.resourcesDirectory })).toBe(
      staged.executorPath,
    );
    expect(execd).toHaveBeenCalledExactlyOnceWith("selected", [], f.options, f.execution);
    expect(native).not.toHaveBeenCalled();
  },
);

it.each([
  "missing manifest",
  "invalid manifest",
  "missing executable",
  "corrupt executable",
  "wrong digest",
  "wrong executable architecture",
  "older helper",
  "newer helper",
  "future protocol",
  "missing target",
])("refuses admission for an invalid staged execd: %s", (kind) => {
  const f = fixture();
  const staged = stageExecd(f, kind === "missing target" ? "arm64" : "x64");
  switch (kind) {
    case "missing manifest":
      rmSync(staged.manifestPath);
      break;
    case "invalid manifest":
      writeFileSync(staged.manifestPath, "{");
      break;
    case "missing executable":
      rmSync(staged.executorPath);
      break;
    case "corrupt executable":
      writeFileSync(staged.executorPath, "corrupt");
      break;
    case "wrong digest":
      writeFileSync(staged.executorPath, Buffer.alloc(512));
      break;
    case "wrong executable architecture": {
      const bytes = readFileSync(staged.executorPath);
      bytes.writeUInt16LE(0xaa64, 68);
      writeFileSync(staged.executorPath, bytes);
      writeFileSync(
        staged.manifestPath,
        JSON.stringify({
          ...staged.manifest,
          targets: {
            "win32-x64": {
              ...staged.manifest.targets["win32-x64"],
              sha256: createHash("sha256").update(bytes).digest("hex"),
            },
          },
        }),
      );
      break;
    }
    case "older helper":
    case "newer helper":
      writeFileSync(
        staged.manifestPath,
        JSON.stringify({
          ...staged.manifest,
          helperVersion: kind === "older helper" ? "0.2.0" : "0.4.1",
        }),
      );
      break;
    case "future protocol":
      writeFileSync(
        staged.manifestPath,
        JSON.stringify({ ...staged.manifest, protocolVersion: 99 }),
      );
      break;
  }
  expect(() => f.factory("selected", [], f.options, f.location, true)).toThrow("not configured");
  expect(execd).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["undeclared file", "partial publication", "corrupt other target"])(
  "rejects staged execd with a %s before executor construction",
  (kind) => {
    const f = fixture();
    const host = stageExecd(f);
    if (kind === "undeclared file")
      writeFileSync(join(f.resourcesDirectory, "execd", "unexpected"), "preserve");
    if (kind === "partial publication") writeFileSync(`${host.manifestPath}.pending`, "partial");
    if (kind === "corrupt other target") {
      const cross = stageExecd(f, "arm64");
      writeFileSync(
        host.manifestPath,
        JSON.stringify({
          ...host.manifest,
          targets: { ...host.manifest.targets, ...cross.manifest.targets },
        }),
      );
      writeFileSync(cross.executorPath, "corrupt");
    }
    expect(() => f.factory("selected", [], f.options, f.location, true)).toThrow("not configured");
    expect(execd).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  },
);

it("keeps controlled WSL refused with an executor configured", () => {
  const f = fixture();
  vi.stubEnv("PORACODE_EXECD_BIN", f.helperPath);
  expect(() => f.factory("wsl.exe", [], f.options, f.location, true)).toThrow(
    "Linux-child retirement",
  );
  expect(() =>
    f.factory(
      "selected",
      [],
      f.options,
      {
        kind: "wsl",
        distro: "selected-fixture",
        linuxPath: "/work",
        uncPath: "\\\\wsl.localhost\\selected-fixture\\work",
      },
      true,
    ),
  ).toThrow("Linux-child retirement");
  expect(execd).not.toHaveBeenCalled();
  expect(native).not.toHaveBeenCalled();
});

it("refuses controlled WSL before selecting an available staged execd", () => {
  const f = fixture();
  stageExecd(f);
  expect(() => f.factory("wsl.exe", [], f.options, f.location, true)).toThrow(
    "Linux-child retirement",
  );
  expect(execd).not.toHaveBeenCalled();
  expect(native).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it("admits an executor on native Windows arm64", () => {
  const f = fixture();
  Object.defineProperty(process, "arch", { configurable: true, value: "arm64" });
  vi.stubEnv("PORACODE_EXECD_BIN", f.helperPath);
  f.factory("selected", [], f.options, f.location, true);
  expect(execd).toHaveBeenCalledExactlyOnceWith("selected", [], f.options, f.execution);
  expect(native).not.toHaveBeenCalled();
});

it.each(["missing", "directory", "empty"])(
  "falls back before effects for a %s executor binary override",
  (kind) => {
    const f = fixture();
    vi.stubEnv(
      "PORACODE_EXECD_BIN",
      kind === "missing" ? join(f.root, "missing.exe") : kind === "directory" ? f.root : "",
    );
    expect(() => f.factory("selected", [], f.options, f.location, true)).toThrow("not configured");
    expect(execd).not.toHaveBeenCalled();
  },
);

it("does not fall back when the selected executor constructor fails", () => {
  const f = fixture();
  vi.stubEnv("PORACODE_EXECD_BIN", f.helperPath);
  execd.mockImplementationOnce(() => {
    throw new Error("executor failed");
  });
  expect(() => f.factory("selected", [], f.options, f.location, true)).toThrow("executor failed");
  expect(native).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it("does not fall back when the staged executor constructor fails", () => {
  const f = fixture();
  stageExecd(f);
  execd.mockImplementationOnce(() => {
    throw new Error("executor failed");
  });
  expect(() => f.factory("selected", [], f.options, f.location, true)).toThrow("executor failed");
  expect(native).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["wsl", "wsl.exe", "C:\\Windows\\System32\\wsl.exe"])(
  "refuses controlled %s without spawning or falling back",
  (command) => {
    expect(() =>
      createSupervisorPtyFactory()(command, [], {}, { kind: "windows", path: "C:\\owned" }, true),
    ).toThrow("Linux-child retirement");
    expect(spawn).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
  },
);

it("refuses a selected WSL location before asset or process effects", () => {
  expect(() =>
    createSupervisorPtyFactory()(
      "selected-provider",
      [],
      {},
      {
        kind: "wsl",
        distro: "selected-fixture",
        linuxPath: "/work",
        uncPath: "\\\\wsl.localhost\\selected-fixture\\work",
      },
      true,
    ),
  ).toThrow("selected distro");
  expect(spawn).not.toHaveBeenCalled();
  expect(native).not.toHaveBeenCalled();
});

it.each(["darwin", "linux"] as const)(
  "refuses a controlled POSIX %s launch cleanly instead of direct-spawning when no executor is available",
  (platform) => {
    const f = fixture();
    Object.defineProperty(process, "platform", { configurable: true, value: platform });
    Object.defineProperty(process, "arch", { configurable: true, value: "x64" });
    expect(() =>
      f.factory("selected-provider", [], f.options, { kind: "posix", path: f.root }, true),
    ).toThrow("not configured");
    expect(spawn).not.toHaveBeenCalled();
    expect(execd).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
  },
);

it.each(["darwin", "linux"] as const)(
  "uses execd by default for a controlled POSIX %s launch without PORACODE_EXECD_BIN when a staged binary resolves",
  (platform) => {
    const f = fixture();
    Object.defineProperty(process, "platform", { configurable: true, value: platform });
    Object.defineProperty(process, "arch", { configurable: true, value: "x64" });
    const staged = stagePosixExecd(f, platform, "x64");
    vi.stubEnv("PORACODE_EXECD_BIN", "");
    expect(resolveSupervisorExecdPath({ resourcesDirectory: f.resourcesDirectory })).toBe(
      staged.executorPath,
    );
    f.factory("selected-provider", ["arg"], f.options, { kind: "posix", path: f.root }, true);
    expect(execd).toHaveBeenCalledExactlyOnceWith(
      "selected-provider",
      ["arg"],
      f.options,
      f.execution,
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
  },
);

it("uses execd by default for a controlled POSIX launch when the binary resolves via the dev/packaged fallback", () => {
  const f = fixture();
  Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
  Object.defineProperty(process, "arch", { configurable: true, value: "arm64" });
  vi.stubEnv("PORACODE_EXECD_BIN", "");
  resolveExecdBinary.mockReturnValue(f.helperPath);
  expect(resolveSupervisorExecdPath({ resourcesDirectory: f.resourcesDirectory })).toBe(
    f.helperPath,
  );
  f.factory("selected-provider", [], f.options, { kind: "posix", path: f.root }, true);
  expect(execd).toHaveBeenCalledExactlyOnceWith("selected-provider", [], f.options, f.execution);
  expect(spawn).not.toHaveBeenCalled();
});

it("ignores the retired PORACODE_CONTROLLED_POSIX_EXECD opt-out", () => {
  const f = fixture();
  Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
  Object.defineProperty(process, "arch", { configurable: true, value: "x64" });
  const staged = stagePosixExecd(f, "darwin", "x64");
  vi.stubEnv("PORACODE_CONTROLLED_POSIX_EXECD", "0");
  vi.stubEnv("PORACODE_EXECD_BIN", "");
  expect(resolveSupervisorExecdPath({ resourcesDirectory: f.resourcesDirectory })).toBe(
    staged.executorPath,
  );
  f.factory("selected-provider", [], f.options, { kind: "posix", path: f.root }, true);
  expect(execd).toHaveBeenCalledExactlyOnceWith("selected-provider", [], f.options, f.execution);
  expect(spawn).not.toHaveBeenCalled();
});

it("keeps uncontrolled POSIX launches on the direct spawn route", () => {
  const direct = {} as IPty;
  vi.mocked(spawn).mockReturnValueOnce(direct);
  Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
  const options = { cols: 80, rows: 24 };
  expect(
    createSupervisorPtyFactory()(
      "ordinary",
      ["arg"],
      options,
      { kind: "posix", path: "/owned" },
      false,
    ),
  ).toBe(direct);
  expect(spawn).toHaveBeenCalledExactlyOnceWith("ordinary", ["arg"], options);
});

it.each([{ formatVersion: 2 }, { protocolVersion: 2 }, { helperVersion: "2.0.0" }])(
  "preserves unsupported helper $formatVersion/$protocolVersion/$helperVersion before effects",
  (fields) => {
    const f = fixture();
    writeFileSync(f.manifestPath, JSON.stringify({ ...f.manifest, ...fields }));
    const before = readFileSync(f.manifestPath);
    expect(() => f.factory("selected-provider", [], f.options, f.location, true)).toThrow(
      "not configured",
    );
    expect(readFileSync(f.manifestPath)).toEqual(before);
    expect(native).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  },
);

it("refuses controlled execution without an executor instead of a direct fallback", () => {
  const f = fixture();
  expect(() =>
    createSupervisorPtyFactory({
      resourcesDirectory: f.resourcesDirectory,
      bundleDirectory: f.root,
    })("selected-provider", [], f.options, f.location, true),
  ).toThrow("not configured");
  Object.defineProperty(process, "arch", { configurable: true, value: "arm64" });
  expect(() => f.factory("selected-provider", [], f.options, f.location, true)).toThrow(
    "not configured",
  );
  expect(spawn).not.toHaveBeenCalled();
});

const wslLocation = {
  kind: "wsl" as const,
  distro: "Ubuntu",
  linuxPath: "/home/u/proj",
  uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\u\\proj",
};

it("routes controlled WSL execution to an available distro executor", () => {
  const f = fixture();
  const direct = {} as IPty;
  const openPty = vi.fn<() => IPty>(() => direct);
  const args = [
    "-d",
    "Ubuntu",
    "--cd",
    "/home/u/proj",
    "--exec",
    "/bin/bash",
    "-l",
    "-i",
    "-c",
    "x",
  ];
  const pty = createSupervisorPtyFactory({ resourcesDirectory: f.resourcesDirectory }, undefined, {
    isAvailable: (distro) => distro === "Ubuntu",
    openPty,
  })("wsl.exe", args, f.options, wslLocation, true, f.execution);
  expect(pty).toBe(direct);
  expect(openPty).toHaveBeenCalledExactlyOnceWith({
    distro: "Ubuntu",
    command: "wsl.exe",
    args,
    options: f.options,
    execution: f.execution,
    linuxPath: "/home/u/proj",
  });
  expect(spawn).not.toHaveBeenCalled();
  expect(native).not.toHaveBeenCalled();
  expect(execd).not.toHaveBeenCalled();
});

it("keeps the honest WSL refusal when no distro executor is available", () => {
  const f = fixture();
  const openPty = vi.fn<() => IPty>(() => ({}) as IPty);
  const factory = createSupervisorPtyFactory(
    { resourcesDirectory: f.resourcesDirectory },
    undefined,
    { isAvailable: () => false, openPty },
  );
  expect(() => factory("wsl.exe", [], f.options, wslLocation, true, f.execution)).toThrow(
    "Linux-child retirement",
  );
  expect(() =>
    createSupervisorPtyFactory({}, undefined, {
      isAvailable: () => true,
      openPty,
    })("wsl.exe", [], f.options, wslLocation, true),
  ).toThrow("authority was not established");
  expect(openPty).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(native).not.toHaveBeenCalled();
});

it("routes an available distro executor only for a WSL location", () => {
  const f = fixture();
  const openPty = vi.fn<() => IPty>(() => ({}) as IPty);
  const factory = createSupervisorPtyFactory(
    { resourcesDirectory: f.resourcesDirectory },
    undefined,
    {
      isAvailable: () => true,
      openPty,
    },
  );
  expect(() => factory("wsl.exe", [], f.options, f.location, true, f.execution)).toThrow(
    "Linux-child retirement",
  );
  expect(openPty).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});
