import { describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import type { GitStateService } from "./GitStateService";
import { createGitStatePrewarm } from "./gitStatePrewarm";

function thread(id: string): Thread {
  return {
    id,
    projectId: "project-1",
    worktreePath: null,
    status: "idle",
    archived: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as Thread;
}

describe("createGitStatePrewarm", () => {
  it("does nothing when there are no threads", () => {
    const refreshInterests = vi.fn<GitStateService["refreshInterests"]>(async () => {});
    createGitStatePrewarm({ refreshInterests }, () => [])();
    expect(refreshInterests).not.toHaveBeenCalled();
  });

  it("refreshes recent thread targets once with a remote fetch", () => {
    const refreshInterests = vi.fn<GitStateService["refreshInterests"]>(async () => {});
    const prewarm = createGitStatePrewarm({ refreshInterests }, () => [thread("a")]);
    prewarm();
    prewarm();
    expect(refreshInterests).toHaveBeenCalledTimes(1);
    expect(refreshInterests).toHaveBeenCalledWith(
      [expect.objectContaining({ kind: "target", projectId: "project-1" })],
      { fetchRemote: true },
    );
  });

  it("swallows a rejected refresh and a throwing thread read", async () => {
    const refreshInterests = vi.fn<GitStateService["refreshInterests"]>(async () => {
      throw new Error("Git state service is shutting down.");
    });
    expect(() => createGitStatePrewarm({ refreshInterests }, () => [thread("a")])()).not.toThrow();
    expect(() =>
      createGitStatePrewarm({ refreshInterests }, () => {
        throw new Error("db closed");
      })(),
    ).not.toThrow();
    await Promise.resolve();
  });
});
