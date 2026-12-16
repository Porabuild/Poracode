import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginInfo } from "./clientTypes";

const mocks = vi.hoisted(() => ({
  command:
    vi.fn<(...args: unknown[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>>(),
  resolve: vi.fn<(...args: unknown[]) => Promise<string | undefined>>(),
  acquire: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  terminal: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
}));
vi.mock("../base", () => ({
  detectProbeLocation: () => ({ kind: "posix", path: "/home/test" }),
  readAgentCommandOutput: mocks.command,
}));
vi.mock("./binary", () => ({
  resolveOpenCodeBinary: mocks.resolve,
}));
vi.mock("./client", () => ({ acquireOpenCodeServer: mocks.acquire }));
vi.mock("./terminalPluginConfig", () => ({ readOpenCodeTerminalPackages: mocks.terminal }));
vi.mock("../publicRegistryTransport", () => ({
  fetchPublicRegistry: async (request: {
    source: string;
    target?: string;
    url?: string;
  }): Promise<{ status: number; body: Buffer }> => {
    const target = request.target ? encodeURIComponent(request.target) : "";
    const url =
      request.source === "agent-version"
        ? request.url
        : request.source === "homebrew-cask"
          ? `https://raw.githubusercontent.com/Homebrew/homebrew-cask/HEAD/Casks/${request.target?.[0]?.toLowerCase()}/${target}.rb`
          : request.source === "homebrew-formula"
            ? `https://formulae.brew.sh/api/formula/${target}.json`
            : request.source === "npm-versions"
              ? `https://registry.npmjs.org/${target}`
              : `https://registry.npmjs.org/${target}/latest`;
    if (!url) throw new Error(`Missing URL for registry source ${request.source}`);
    const response = await fetch(url, {});
    const shaped = response as Response & {
      json?: () => Promise<unknown>;
      text?: () => Promise<string>;
    };
    const body =
      typeof shaped.arrayBuffer === "function"
        ? Buffer.from(await shaped.arrayBuffer())
        : typeof shaped.json === "function"
          ? Buffer.from(JSON.stringify(await shaped.json()) ?? "null")
          : Buffer.from((await shaped.text?.()) ?? "");
    return { status: response.status ?? (response.ok ? 200 : 500), body };
  },
}));
import {
  listNativeOpenCodePlugins,
  manageOpenCodePlugins,
  npmPackageName,
  openCodeNativePlugins,
  openCodePluginPackages,
  resolveNpmLatestVersion,
  validateOpenCodePluginTarget,
} from "./plugins";

const plugin: PluginInfo = {
  id: "goal",
  source: { type: "package", target: "@vendor/goal", version: "1.2.3", outdated: true },
  features: { server: true, tui: true },
  state: { status: "active" },
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolve.mockResolvedValue("/bin/provider");
  mocks.command.mockResolvedValue({ ok: true, stdout: "installed", stderr: "" });
  mocks.terminal.mockResolvedValue([]);
});

function setup() {
  const list = vi.fn<() => Promise<{ data: PluginInfo[] }>>().mockResolvedValue({ data: [plugin] });
  const update = vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined);
  const dispose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  mocks.acquire.mockResolvedValue({
    client: {
      plugin: {
        list,
        check: list,
        update,
      },
    },
    dispose,
  });
  return { list, update, dispose };
}

describe("OpenCode native plugin manager", () => {
  it("normalizes package metadata without exposing local or built-in entries", () => {
    expect(openCodePluginPackages([plugin, { ...plugin, source: { type: "builtin" } }])).toEqual([
      {
        target: "@vendor/goal",
        id: "goal",
        version: "1.2.3",
        status: "active",
        outdated: true,
        server: true,
        terminal: true,
      },
    ]);
  });
  it.each(["--help", "", "pkg\nother", "pkg other", "-bad"])(
    "rejects unsafe command targets: %s",
    (target) => {
      expect(() => validateOpenCodePluginTarget(target)).toThrow("Invalid plugin package");
    },
  );
  it("passes a package as one argv value using the native database", async () => {
    const { dispose } = setup();
    const result = await manageOpenCodePlugins({
      env: { kind: "native" },
      action: "install",
      target: "@vendor/goal",
    });
    expect(mocks.command).toHaveBeenCalledWith(
      expect.anything(),
      "/bin/provider",
      ["plugin", "add", "@vendor/goal"],
      expect.objectContaining({ timeoutMs: 120_000 }),
    );
    expect(result.packages).toHaveLength(1);
    expect(dispose).toHaveBeenCalledOnce();
  });
  it("uses the acquired native API for updates without starting a separate background service", async () => {
    const { update, dispose } = setup();
    await manageOpenCodePlugins({
      env: { kind: "native" },
      action: "update",
      target: "@vendor/goal",
    });
    expect(update).toHaveBeenCalledWith({ targets: ["@vendor/goal"] }, expect.anything());
    expect(mocks.command).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });
  it("does not report failed installs as successful and permits a later retry", async () => {
    setup();
    mocks.command.mockResolvedValueOnce({ ok: false, stdout: "", stderr: "failed" });
    await expect(
      manageOpenCodePlugins({
        env: { kind: "native" },
        action: "install",
        target: "@vendor/goal",
      }),
    ).rejects.toThrow("could not update");
    expect(mocks.acquire).not.toHaveBeenCalled();
    await expect(
      manageOpenCodePlugins({
        env: { kind: "native" },
        action: "install",
        target: "@vendor/goal",
      }),
    ).resolves.toHaveProperty("packages");
  });
  it("releases the server lease after inventory errors", async () => {
    const { list, dispose } = setup();
    list.mockRejectedValueOnce(new Error("offline"));
    await expect(
      manageOpenCodePlugins({ env: { kind: "native" }, action: "list" }),
    ).rejects.toThrow("offline");
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("extracts active local and package plugins for native plugin discovery", () => {
    const localPlugin: PluginInfo = {
      id: "github-tools",
      source: { type: "local", path: "/workspace/.opencode/plugins/github" },
      features: { server: true, tui: true },
      state: { status: "active" },
    };
    const failedPlugin: PluginInfo = {
      id: "broken",
      source: { type: "package", target: "@vendor/broken@1.0.0", version: "1.0.0" },
      features: { server: true, tui: true },
      state: { status: "failed", error: "load error" },
    };
    expect(
      openCodeNativePlugins([
        localPlugin,
        plugin,
        failedPlugin,
        { ...plugin, source: { type: "builtin" } },
      ]),
    ).toEqual([
      { name: "github-tools", root: "/workspace/.opencode/plugins/github" },
      { name: "github", root: "/workspace/.opencode/plugins/github" },
      { name: "@vendor/goal", root: "@vendor/goal" },
      { name: "goal", root: "@vendor/goal" },
    ]);
  });

  it("queries the OpenCode server for native plugins and disposes cleanly", async () => {
    const { list, dispose } = setup();
    const result = await listNativeOpenCodePlugins({
      envKind: "posix",
    });
    expect(result).toEqual([
      { name: "@vendor/goal", root: "@vendor/goal" },
      { name: "goal", root: "@vendor/goal" },
    ]);
    expect(list).toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledWith({ closeServerIfIdle: true });
  });

  it("returns empty native plugins when the OpenCode binary is unavailable", async () => {
    mocks.resolve.mockResolvedValueOnce(undefined);
    await expect(listNativeOpenCodePlugins({ envKind: "posix" })).resolves.toEqual([]);
    expect(mocks.acquire).not.toHaveBeenCalled();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("carries the server updating flag and waits for an update to finish", async () => {
  const updating: PluginInfo = {
    ...plugin,
    source: {
      type: "package",
      target: "@vendor/goal",
      version: "1.2.3",
      outdated: true,
      updating: true,
    },
  };
  const updated: PluginInfo = {
    ...plugin,
    source: { type: "package", target: "@vendor/goal", version: "1.3.0" },
  };
  expect(openCodePluginPackages([updating])[0]).toMatchObject({ updating: true });
  const { list } = setup();
  list
    .mockResolvedValueOnce({ data: [updating] })
    .mockResolvedValueOnce({ data: [updating] })
    .mockResolvedValueOnce({ data: [updated] });
  const result = await manageOpenCodePlugins({
    env: { kind: "native" },
    action: "update",
    target: "@vendor/goal",
  });
  expect(result.packages).toEqual([
    expect.objectContaining({ target: "@vendor/goal", version: "1.3.0", outdated: false }),
  ]);
  expect(list).toHaveBeenCalledTimes(3);
});

it("resolves the version an update would install from the npm registry on check", async () => {
  setup();
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue({
    ok: true,
    json: async () => ({ version: "1.3.0" }),
  } as Response);
  vi.stubGlobal("fetch", fetchMock);
  const result = await manageOpenCodePlugins({ env: { kind: "native" }, action: "check" });
  expect(result.packages).toEqual([
    expect.objectContaining({ version: "1.2.3", latestVersion: "1.3.0" }),
  ]);
  expect(fetchMock).toHaveBeenCalledWith(
    "https://registry.npmjs.org/%40vendor%2Fgoal/latest",
    expect.anything(),
  );
});

it("only resolves latest versions for plain npm targets", async () => {
  expect(npmPackageName("@vendor/goal@1.2.3")).toBe("@vendor/goal");
  expect(npmPackageName("goal-plugin")).toBe("goal-plugin");
  expect(npmPackageName("https://example.com/goal.git")).toBeUndefined();
  expect(npmPackageName("git@github.com:vendor/goal.git")).toBeUndefined();
  expect(npmPackageName("github:vendor/goal")).toBeUndefined();
  expect(npmPackageName("./local/goal")).toBeUndefined();
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  await expect(resolveNpmLatestVersion("https://example.com/goal.git")).resolves.toBeUndefined();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("waits for the native watcher to remove a package before returning", async () => {
  const { list } = setup();
  list
    .mockResolvedValueOnce({ data: [plugin] })
    .mockResolvedValueOnce({ data: [plugin] })
    .mockResolvedValueOnce({ data: [] });
  const result = await manageOpenCodePlugins({
    env: { kind: "native" },
    action: "remove",
    target: "@vendor/goal",
  });
  expect(result.packages).toEqual([]);
  expect(list).toHaveBeenCalledTimes(3);
});
