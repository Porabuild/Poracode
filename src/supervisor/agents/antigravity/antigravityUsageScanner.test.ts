import { describe, expect, it, vi } from "vitest";
import type { UsageSnapshot } from "@poracode/agents-usage";
import type { AgentStatus } from "@/shared/contracts";
import {
  scanAntigravityUsage,
  type AntigravityUsageRuntime,
  type AntigravityUsageScannerDeps,
} from "./antigravityUsageScanner";

const NOW = 1_717_000_000_000;

function runtimeStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    kind: "antigravity",
    label: "Antigravity",
    installed: true,
    authState: "authenticated",
    envKind: "posix",
    capabilities: {},
    executablePath: "/opt/agy",
    runtimeVariants: {
      cli: {
        presentationMode: "terminal",
        installed: true,
        authState: "authenticated",
        authUsesProviderLogin: true,
        capabilities: {},
      },
      acp: {
        presentationMode: "gui",
        installed: true,
        authState: "authenticated",
        authUsesProviderLogin: true,
        capabilities: {},
      },
    },
    ...overrides,
  } as unknown as AgentStatus;
}

function usageRuntime(status: AgentStatus): AntigravityUsageRuntime {
  return { status };
}

type RuntimeVariant = NonNullable<AgentStatus["runtimeVariants"]>[string];

function cliVariant(overrides: Partial<RuntimeVariant> = {}): RuntimeVariant {
  return {
    presentationMode: "terminal",
    installed: true,
    authState: "authenticated",
    authUsesProviderLogin: true,
    capabilities: {} as never,
    ...overrides,
  };
}

const CLI_SNAPSHOT: UsageSnapshot = {
  providerId: "antigravity",
  status: "ok",
  windows: [{ id: "antigravity:gemini:weekly", label: "Gemini · Weekly", usedPercent: 12 }],
  fetchedAt: NOW,
};

function unavailable(status: "auth-missing" | "error"): UsageSnapshot {
  return { providerId: "antigravity", status, windows: [], fetchedAt: NOW };
}

describe("scanAntigravityUsage", () => {
  it("returns the qualified CLI snapshot", async () => {
    const readCliUsage = vi.fn<NonNullable<AntigravityUsageScannerDeps["readCliUsage"]>>(
      async () => CLI_SNAPSHOT,
    );

    const snapshot = await scanAntigravityUsage(NOW, {
      getRuntime: async () => usageRuntime(runtimeStatus()),
      readCliUsage,
    });

    expect(snapshot).toBe(CLI_SNAPSHOT);
    expect(readCliUsage).toHaveBeenCalledWith(
      "/opt/agy",
      expect.objectContaining({ kind: "posix" }),
      NOW,
      expect.anything(),
    );
  });

  it("passes a wsl project location to the CLI read for wsl runtimes", async () => {
    const readCliUsage = vi.fn<NonNullable<AntigravityUsageScannerDeps["readCliUsage"]>>(
      async () => CLI_SNAPSHOT,
    );
    const status = runtimeStatus({ envKind: "wsl", envDistro: "Ubuntu" });

    const snapshot = await scanAntigravityUsage(NOW, {
      getRuntime: async () => usageRuntime(status),
      readCliUsage,
    });

    expect(snapshot).toBe(CLI_SNAPSHOT);
    expect(readCliUsage).toHaveBeenCalledWith(
      "/opt/agy",
      {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/tmp",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\tmp",
      },
      NOW,
      expect.anything(),
    );
  });

  it("returns auth-missing when no runtime is available", async () => {
    const readCliUsage = vi.fn<NonNullable<AntigravityUsageScannerDeps["readCliUsage"]>>(
      async () => CLI_SNAPSHOT,
    );

    const snapshot = await scanAntigravityUsage(NOW, {
      getRuntime: async () => undefined,
      readCliUsage,
    });

    expect(snapshot).toEqual(unavailable("auth-missing"));
    expect(readCliUsage).not.toHaveBeenCalled();
  });

  it("returns auth-missing when the CLI lane is not installed", async () => {
    // Quota scanning is CLI-only: there is no ACP fallback lane, so a machine
    // without the CLI lane has no supported quota source at all.
    const readCliUsage = vi.fn<NonNullable<AntigravityUsageScannerDeps["readCliUsage"]>>(
      async () => CLI_SNAPSHOT,
    );
    const status = runtimeStatus({
      executablePath: undefined,
      runtimeVariants: {
        cli: cliVariant({ installed: false, authState: "missing" }),
        acp: {
          presentationMode: "gui",
          installed: true,
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities: {} as never,
        },
      },
    });

    const snapshot = await scanAntigravityUsage(NOW, {
      getRuntime: async () => usageRuntime(status),
      readCliUsage,
    });

    expect(snapshot).toEqual(unavailable("auth-missing"));
    expect(readCliUsage).not.toHaveBeenCalled();
  });

  it("skips an unauthenticated CLI even when an executable is present", async () => {
    const readCliUsage = vi.fn<NonNullable<AntigravityUsageScannerDeps["readCliUsage"]>>(
      async () => CLI_SNAPSHOT,
    );
    const status = runtimeStatus({
      runtimeVariants: {
        cli: cliVariant({ authState: "missing" }),
        acp: {
          presentationMode: "gui",
          installed: true,
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities: {} as never,
        },
      },
    });

    const snapshot = await scanAntigravityUsage(NOW, {
      getRuntime: async () => usageRuntime(status),
      readCliUsage,
    });

    expect(snapshot).toEqual(unavailable("auth-missing"));
    expect(readCliUsage).not.toHaveBeenCalled();
  });

  it("skips the native Windows CLI lane whose auth came from the provider login", async () => {
    // Native Windows browser suppression is unqualified, so the CLI is never
    // started there when its sign-in is the browser-based provider login.
    const readCliUsage = vi.fn<NonNullable<AntigravityUsageScannerDeps["readCliUsage"]>>(
      async () => CLI_SNAPSHOT,
    );

    const snapshot = await scanAntigravityUsage(NOW, {
      getRuntime: async () => usageRuntime(runtimeStatus({ envKind: "windows" })),
      readCliUsage,
    });

    expect(snapshot).toEqual(unavailable("auth-missing"));
    expect(readCliUsage).not.toHaveBeenCalled();
  });

  it("uses the CLI on native Windows when auth did not come from the provider login", async () => {
    const readCliUsage = vi.fn<NonNullable<AntigravityUsageScannerDeps["readCliUsage"]>>(
      async () => CLI_SNAPSHOT,
    );
    const status = runtimeStatus({
      envKind: "windows",
      runtimeVariants: {
        cli: cliVariant({ authUsesProviderLogin: false }),
        acp: {
          presentationMode: "gui",
          installed: true,
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities: {} as never,
        },
      },
    });

    const snapshot = await scanAntigravityUsage(NOW, {
      getRuntime: async () => usageRuntime(status),
      readCliUsage,
    });

    expect(snapshot).toBe(CLI_SNAPSHOT);
    expect(readCliUsage).toHaveBeenCalledOnce();
  });

  it("returns error when the CLI read fails", async () => {
    const readCliUsage = vi.fn<NonNullable<AntigravityUsageScannerDeps["readCliUsage"]>>(
      async () => {
        throw new Error("CLI timed out");
      },
    );

    const snapshot = await scanAntigravityUsage(NOW, {
      getRuntime: async () => usageRuntime(runtimeStatus()),
      readCliUsage,
    });

    expect(snapshot).toEqual(unavailable("error"));
    expect(readCliUsage).toHaveBeenCalledOnce();
  });

  it("returns error when the CLI read produces no measured quota", async () => {
    const snapshot = await scanAntigravityUsage(NOW, {
      getRuntime: async () => usageRuntime(runtimeStatus()),
      readCliUsage: async () => undefined,
    });

    expect(snapshot).toEqual(unavailable("error"));
  });

  it("returns error when the CLI snapshot has no measured windows", async () => {
    const snapshot = await scanAntigravityUsage(NOW, {
      getRuntime: async () => usageRuntime(runtimeStatus()),
      readCliUsage: async () => ({
        providerId: "antigravity",
        status: "ok",
        windows: [],
        fetchedAt: NOW,
      }),
    });

    expect(snapshot).toEqual(unavailable("error"));
  });

  it("does not start runtime work when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const getRuntime = vi.fn<NonNullable<AntigravityUsageScannerDeps["getRuntime"]>>(async () =>
      usageRuntime(runtimeStatus()),
    );

    const snapshot = await scanAntigravityUsage(NOW, {
      getRuntime,
      signal: controller.signal,
    });

    expect(snapshot.status).toBe("error");
    expect(getRuntime).not.toHaveBeenCalled();
  });
});
