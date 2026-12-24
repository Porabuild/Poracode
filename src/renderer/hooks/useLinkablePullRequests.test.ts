// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GhListPullRequestsResult, Project } from "@/shared/contracts";
import { useLinkablePullRequests } from "./useLinkablePullRequests";

const list = vi.hoisted(() => vi.fn<() => Promise<GhListPullRequestsResult>>());
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({ forgeListPullRequestsInState: list }),
}));

const project: Project = {
  id: "p1",
  name: "Project",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-12-24T00:00:00.000Z",
};

describe("useLinkablePullRequests", () => {
  beforeEach(() => list.mockReset());

  it("reads only while the dialog is open, and reports loading", async () => {
    list.mockResolvedValue({ pullRequests: [], viewerLogin: "viewer" });
    const { result, rerender } = renderHook(({ open }) => useLinkablePullRequests(project, open), {
      initialProps: { open: false },
    });
    expect(list).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);

    rerender({ open: true });
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
  });

  it("reports a failed read and tries again the next time the dialog opens", async () => {
    list.mockRejectedValueOnce(new Error("Host is offline"));
    const { result, rerender } = renderHook(({ open }) => useLinkablePullRequests(project, open), {
      initialProps: { open: true },
    });
    await waitFor(() => expect(result.current.error).toContain("Host is offline"));

    list.mockResolvedValueOnce({ pullRequests: [], viewerLogin: "viewer" });
    rerender({ open: false });
    rerender({ open: true });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });
});
