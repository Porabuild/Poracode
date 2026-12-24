import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ForgeRepository, PrStackInfo } from "@/shared/contracts";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePrPanelStack } from "./usePrPanelStack";

const forgeGetPrStack = vi.hoisted(() => vi.fn<() => Promise<{ stack: PrStackInfo | null }>>());
vi.mock("@/renderer/bridge", () => ({ readBridge: () => ({ forgeGetPrStack }) }));

const source = (stacks: boolean): ForgeRepository => ({
  forge: "github",
  host: "https://github.com",
  repository: "example/poracode",
  remote: "origin",
  capabilities: {
    mergeMethods: ["squash"],
    reviewDecisions: ["approve"],
    draft: true,
    reopen: true,
    updateBranch: true,
    rebaseBranch: true,
    edit: true,
    checks: true,
    reviewThreads: true,
    expectedHeadMerge: true,
    autoMerge: true,
    autoFix: true,
    adminMerge: true,
    ...(stacks ? { stacks } : {}),
  },
});
const stack: PrStackInfo = {
  kind: "derived",
  base: "main",
  layers: [
    { number: 1, headBranch: "a", baseBranch: "main", state: "open" },
    { number: 2, headBranch: "b", baseBranch: "a", state: "open" },
  ],
};
const input = (overrides: Partial<Parameters<typeof usePrPanelStack>[0]> = {}) => ({
  enabled: true,
  cacheKey: "p1#2",
  prNumber: 2,
  headSha: "sha-1",
  baseBranch: "a",
  source: source(true),
  projectLocation: { kind: "posix" as const, path: "/repo" },
  refreshKey: "0",
  ...overrides,
});
const stored = () => useGitStore.getState().prStacks["p1#2"];

describe("usePrPanelStack", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useGitStore.setState({ prStacks: {} });
    forgeGetPrStack.mockResolvedValue({ stack });
  });

  it("asks only hosts that report stacks", () => {
    renderHook(() => usePrPanelStack(input({ source: source(false) })));
    renderHook(() => usePrPanelStack(input({ enabled: false })));
    expect(forgeGetPrStack).not.toHaveBeenCalled();
  });

  it("reads once per state and again after a refresh, a push or a retarget", async () => {
    const { rerender } = renderHook((props) => usePrPanelStack(props), { initialProps: input() });
    await waitFor(() => expect(stored()).toEqual(stack));
    rerender(input());
    expect(forgeGetPrStack).toHaveBeenCalledTimes(1);

    rerender(input({ refreshKey: "1" }));
    expect(forgeGetPrStack).toHaveBeenCalledTimes(2);
    rerender(input({ refreshKey: "1", headSha: "sha-2" }));
    expect(forgeGetPrStack).toHaveBeenCalledTimes(3);
    rerender(input({ refreshKey: "1", headSha: "sha-2", baseBranch: "main" }));
    expect(forgeGetPrStack).toHaveBeenCalledTimes(4);
  });

  it("keeps the last stack when a later read fails", async () => {
    const { rerender } = renderHook((props) => usePrPanelStack(props), { initialProps: input() });
    await waitFor(() => expect(stored()).toEqual(stack));
    const failure = Promise.reject(new Error("offline"));
    forgeGetPrStack.mockReturnValueOnce(failure);
    rerender(input({ refreshKey: "1" }));
    await failure.catch(() => undefined);
    expect(stored()).toEqual(stack);
  });
});
