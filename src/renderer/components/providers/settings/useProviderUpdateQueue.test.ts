import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus } from "@/shared/contracts";
import { hostScopedKey } from "./agentManagementHost";
import { resetProviderUpdateQueueStore } from "./providerUpdateQueueStore";
import { useProviderUpdateQueue, type ProviderUpdateTarget } from "./useProviderUpdateQueue";

function target(kind: string, hostKey = "local"): ProviderUpdateTarget {
  return { hostKey, agent: { kind } as AgentStatus, targetVersion: "2.0.0" };
}

describe("useProviderUpdateQueue", () => {
  beforeEach(() => {
    resetProviderUpdateQueueStore();
  });

  it("continues after a failure, refills free slots, and waits for all active jobs", async () => {
    const completions = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
    const run = vi.fn<(target: ProviderUpdateTarget) => Promise<void>>(
      ({ agent }: ProviderUpdateTarget) =>
        new Promise<void>((resolve, reject) => {
          completions.set(agent.kind, { resolve, reject });
        }),
    );
    const onError = vi.fn<(error: unknown, target: ProviderUpdateTarget) => void>();
    const { result } = renderHook(() => useProviderUpdateQueue(run, onError));
    act(() =>
      result.current.updateAll([target("a"), target("b"), target("c"), target("d"), target("e")]),
    );
    expect(run).toHaveBeenCalledTimes(3);
    expect(result.current.pendingUpdates.get(hostScopedKey("local", "d"))?.phase).toBe("queued");

    const error = new Error("Installation failed");
    await act(async () => completions.get("b")?.reject(error));
    expect(onError).toHaveBeenCalledWith(error, target("b"));
    expect(run).toHaveBeenCalledTimes(4);
    expect(result.current.updateAllProgress).toEqual({ completed: 1, total: 5 });
    expect(result.current.pendingUpdates.has(hostScopedKey("local", "b"))).toBe(false);

    await act(async () => completions.get("d")?.resolve());
    expect(run).toHaveBeenCalledTimes(5);
    expect(result.current.updateAllProgress).toEqual({ completed: 2, total: 5 });
    expect(result.current.isUpdatingAll).toBe(true);

    await act(async () => {
      for (const kind of ["a", "c", "e"]) completions.get(kind)?.resolve();
    });
    await waitFor(() => expect(result.current.isUpdatingAll).toBe(false));
    expect(result.current.pendingUpdates.size).toBe(0);
    expect(result.current.updateAllProgress).toBeUndefined();
  });

  it("deduplicates rapid manual/bulk requests and blocks new manual jobs during a batch", async () => {
    const completions: Array<() => void> = [];
    const run = vi.fn<() => Promise<void>>(
      () => new Promise<void>((resolve) => completions.push(resolve)),
    );
    const { result } = renderHook(() =>
      useProviderUpdateQueue(run, vi.fn<(error: unknown, target: ProviderUpdateTarget) => void>()),
    );
    act(() => {
      result.current.updateKind(target("a"));
      result.current.updateKind(target("a"));
      result.current.updateAll([target("a"), target("b"), target("b")]);
      result.current.updateAll([target("c")]);
      result.current.updateKind(target("c"));
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.current.updateAllProgress).toEqual({ completed: 0, total: 1 });
    expect(result.current.pendingUpdates.size).toBe(2);
    await act(async () => completions.forEach((resolve) => resolve()));
    expect(result.current.pendingUpdates.size).toBe(0);
    expect(result.current.isUpdatingAll).toBe(false);
  });

  it("keeps the same provider kind separate across hosts", async () => {
    const completions = new Map<string, () => void>();
    const run = vi.fn<(target: ProviderUpdateTarget) => Promise<void>>(
      ({ hostKey, agent }) =>
        new Promise<void>((resolve) => {
          completions.set(hostScopedKey(hostKey, agent.kind), resolve);
        }),
    );
    const { result } = renderHook(() =>
      useProviderUpdateQueue(run, vi.fn<(error: unknown, target: ProviderUpdateTarget) => void>()),
    );

    act(() => result.current.updateKind(target("claude", "conn-1")));
    expect(result.current.pendingUpdates.has(hostScopedKey("conn-1", "claude"))).toBe(true);
    expect(result.current.pendingUpdates.has(hostScopedKey("local", "claude"))).toBe(false);

    act(() => result.current.updateKind(target("claude", "local")));
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.current.pendingUpdates.get(hostScopedKey("local", "claude"))?.phase).toBe(
      "updating",
    );

    await act(async () => completions.get(hostScopedKey("conn-1", "claude"))?.());
    expect(result.current.pendingUpdates.has(hostScopedKey("conn-1", "claude"))).toBe(false);
    expect(result.current.pendingUpdates.has(hostScopedKey("local", "claude"))).toBe(true);

    await act(async () => completions.get(hostScopedKey("local", "claude"))?.());
    expect(result.current.pendingUpdates.size).toBe(0);
  });

  it("isolates Update all and manual updates per environment scopeKey and preserves progress across re-renders", async () => {
    const completions = new Map<string, () => void>();
    const onError = vi.fn<(error: unknown, target: ProviderUpdateTarget) => void>();
    const run = vi.fn<(target: ProviderUpdateTarget) => Promise<void>>(
      ({ hostKey, agent }) =>
        new Promise<void>((resolve) => {
          completions.set(`${hostKey}:${agent.kind}:${completions.size}`, resolve);
        }),
    );

    let activeScope = hostScopedKey("local", "local");
    const view = renderHook(
      ({ scope }: { scope: string }) => useProviderUpdateQueue(run, onError, scope),
      { initialProps: { scope: activeScope } },
    );

    act(() => view.result.current.updateAll([target("claude", "local"), target("codex", "local")]));
    expect(view.result.current.isUpdatingAll).toBe(true);
    expect(view.result.current.updateAllProgress).toEqual({ completed: 0, total: 2 });

    // Switching to WSL Ubuntu on the same host must NOT inherit or block on native's Update all.
    activeScope = hostScopedKey("local", "local/wsl:Ubuntu");
    view.rerender({ scope: activeScope });
    expect(view.result.current.isUpdatingAll).toBe(false);
    expect(view.result.current.updateAllProgress).toBeUndefined();
    expect(view.result.current.pendingUpdates.size).toBe(0);

    act(() => view.result.current.updateKind(target("gemini", "local")));
    expect(run).toHaveBeenCalledTimes(3);
    expect(view.result.current.pendingUpdates.get(hostScopedKey("local", "gemini"))?.phase).toBe(
      "updating",
    );

    // Switching back to native still shows native's active Update all progress.
    view.rerender({ scope: hostScopedKey("local", "local") });
    expect(view.result.current.isUpdatingAll).toBe(true);
    expect(view.result.current.updateAllProgress).toEqual({ completed: 0, total: 2 });

    await act(async () => {
      for (const resolve of completions.values()) resolve();
    });
    await waitFor(() => expect(view.result.current.isUpdatingAll).toBe(false));
    expect(view.result.current.pendingUpdates.size).toBe(0);
  });

  it("does not strand queued Update all targets when onError throws", async () => {
    const completions = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
    const run = vi.fn<(target: ProviderUpdateTarget) => Promise<void>>(
      ({ agent }: ProviderUpdateTarget) =>
        new Promise<void>((resolve, reject) => {
          completions.set(agent.kind, { resolve, reject });
        }),
    );
    const onError = vi.fn<(error: unknown, target: ProviderUpdateTarget) => void>(() => {
      throw new Error("toast failed");
    });
    const { result } = renderHook(() => useProviderUpdateQueue(run, onError));
    act(() => result.current.updateAll([target("a"), target("b"), target("c"), target("d")]));
    expect(run).toHaveBeenCalledTimes(3);

    await act(async () => completions.get("a")?.reject(new Error("boom")));
    expect(onError).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(4);
    expect(result.current.updateAllProgress).toEqual({ completed: 1, total: 4 });

    await act(async () => {
      for (const kind of ["b", "c", "d"]) completions.get(kind)?.resolve();
    });
    await waitFor(() => expect(result.current.isUpdatingAll).toBe(false));
    expect(result.current.pendingUpdates.size).toBe(0);
  });
});
