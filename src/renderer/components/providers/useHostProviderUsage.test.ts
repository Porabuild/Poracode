import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { UsageSnapshot } from "@/shared/contracts";
import { useHostUsageStore } from "@/renderer/state/hostUsageStore";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { threadUsageAgent, useHostProviderUsage } from "./useHostProviderUsage";

function snapshot(providerId: string, account: string): UsageSnapshot {
  return { providerId, authenticatedAs: account, status: "ok", windows: [], fetchedAt: 100 };
}

const codex = { kind: "codex", instanceId: undefined } as const;

beforeEach(() => {
  useProviderUsageStore.setState({ snapshots: {} });
  useHostUsageStore.setState({ hosts: {} });
  useSharedSettings.setState({ agentInstances: {} });
  useRemoteServersStore.setState({
    servers: [
      {
        desktopId: "studio",
        label: "Studio",
        endpoint: "http://127.0.0.1:1234",
        accessToken: "token",
        scopes: ["session:read"],
      },
    ],
    runtime: { studio: { status: "offline", projects: [], threads: [] } },
  });
  const request = useHostUsageStore.getState().begin("studio");
  useHostUsageStore.getState().complete("studio", request, [snapshot("codex", "host-account")]);
  useProviderUsageStore.getState().mergeSnapshot(snapshot("codex", "device-account"));
});

describe("useHostProviderUsage", () => {
  it("reads the managed host's live snapshot from the supervisor-fed store", () => {
    const { result } = renderHook(() => useHostProviderUsage(undefined, codex));
    expect(result.current.providerId).toBe("codex");
    expect(result.current.snapshot?.authenticatedAs).toBe("device-account");
  });

  it("reads a paired host's snapshot from its own connection, never the managed one", () => {
    const { result } = renderHook(() => useHostProviderUsage("studio", codex));
    expect(result.current.snapshot?.authenticatedAs).toBe("host-account");
    expect(result.current.view.canRead).toBe(true);
  });

  it("returns no paired snapshot without read permission", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "studio",
          label: "Studio",
          endpoint: "http://127.0.0.1:1234",
          accessToken: "token",
          scopes: [],
        },
      ],
    });
    const { result } = renderHook(() => useHostProviderUsage("studio", codex));
    expect(result.current.snapshot).toBeUndefined();
  });

  it("resolves unified grok and grok:<profile> snapshots across CLI, ACP, SDK, Windows, and WSL threads", () => {
    const store = useProviderUsageStore.getState();
    store.mergeSnapshot(snapshot("grok", "Base Grok"));
    store.mergeSnapshot(snapshot("grok:work", "Unified Work"));

    const baseSdk = threadUsageAgent(
      {
        agentKind: "grok",
        config: { model: "shared", runtimeVariant: "sdk" },
      },
      { kind: "windows", path: "C:\\work" },
    );
    const workWsl = threadUsageAgent(
      {
        agentKind: "grok:work",
        config: { model: "shared", runtimeVariant: "acp" },
      },
      {
        kind: "wsl",
        distro: "Ubuntu Work",
        linuxPath: "/work",
        uncPath: "\\\\wsl$\\Ubuntu Work\\work",
      },
    );
    const { result: baseResult } = renderHook(() => useHostProviderUsage(undefined, baseSdk));
    expect(baseResult.current.providerId).toBe("grok");
    expect(baseResult.current.snapshot?.authenticatedAs).toBe("Base Grok");

    const { result: workResult } = renderHook(() => useHostProviderUsage(undefined, workWsl));
    expect(workResult.current.providerId).toBe("grok:work");
    expect(workResult.current.snapshot?.authenticatedAs).toBe("Unified Work");
  });

  it("falls back to legacy SDK account when viewing an older host without canonical snapshot", () => {
    const store = useProviderUsageStore.getState();
    store.mergeSnapshot(snapshot("grok:work@native", "Windows CLI"));
    store.mergeSnapshot(snapshot("cursor:work", "SDK Account"));
    const agent = threadUsageAgent(
      {
        agentKind: "grok:work",
        config: { model: "shared", runtimeVariant: "acp" },
        sessionRef: { providerSessionId: "sdk:resume", discoveredAt: "2026-01-01T00:00:00Z" },
      },
      { kind: "windows", path: "C:\\work" },
    );
    const { result } = renderHook(() => useHostProviderUsage(undefined, agent));
    expect(result.current.providerId).toBe("cursor:work");
    expect(result.current.snapshot?.authenticatedAs).toBe("SDK Account");
  });

  it("falls back to a paired older host's exact WSL account and never falls back to native or another distro", () => {
    const store = useHostUsageStore.getState();
    const request = store.begin("studio");
    store.complete("studio", request, [
      { providerId: "grok:work", status: "unsupported", windows: [], fetchedAt: 100 },
      snapshot("grok:work@native", "Windows CLI"),
      snapshot("grok:work@wsl:Debian", "Debian CLI"),
      snapshot("grok:work@wsl:Ubuntu%20Work", "Ubuntu CLI"),
      snapshot("cursor:work", "SDK Account"),
    ]);
    const { result, rerender } = renderHook(
      ({ distro }) =>
        useHostProviderUsage("studio", {
          kind: "grok:work",
          instanceId: undefined,
          runtimeVariant: "acp",
          environment: { kind: "wsl", distro },
        }),
      { initialProps: { distro: "Ubuntu Work" } },
    );
    expect(result.current.providerId).toBe("grok:work@wsl:Ubuntu%20Work");
    expect(result.current.snapshot?.authenticatedAs).toBe("Ubuntu CLI");
    rerender({ distro: "Fedora" });
    expect(result.current.snapshot).toBeUndefined();
  });

  it("maps historical cursor and cursor:<profile> threads onto canonical grok accounts and legacy fallbacks", () => {
    const store = useProviderUsageStore.getState();
    store.mergeSnapshot(snapshot("grok", "Unified Grok"));
    store.mergeSnapshot(snapshot("grok:work", "Unified Work"));

    const baseCursor = threadUsageAgent({ agentKind: "cursor", config: { model: "shared" } });
    const { result: baseResult } = renderHook(() => useHostProviderUsage(undefined, baseCursor));
    expect(baseResult.current.providerId).toBe("grok");
    expect(baseResult.current.label).toBe("Grok Build");
    expect(baseResult.current.snapshot?.authenticatedAs).toBe("Unified Grok");

    const hostReq = useHostUsageStore.getState().begin("studio");
    useHostUsageStore.getState().complete("studio", hostReq, [snapshot("cursor:work", "Old SDK")]);
    const workCursor = threadUsageAgent({
      agentKind: "cursor:work",
      agentInstanceId: "work",
      config: { model: "shared" },
    });
    const { result: workResult } = renderHook(() => useHostProviderUsage("studio", workCursor));
    expect(workResult.current.providerId).toBe("cursor:work");
    expect(workResult.current.label).toBe("Grok Build work");
    expect(workResult.current.snapshot?.authenticatedAs).toBe("Old SDK");
  });

  it("has no provider without an agent", () => {
    const { result } = renderHook(() => useHostProviderUsage(undefined, undefined));
    expect(result.current.providerId).toBe("");
    expect(result.current.snapshot).toBeUndefined();
  });
});
