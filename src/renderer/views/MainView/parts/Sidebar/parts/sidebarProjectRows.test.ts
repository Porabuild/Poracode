// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { Thread, ThreadStatus } from "@/shared/contracts";
import { buildSidebarProjectRows, pinnedGapIndex, type SidebarRow } from "./sidebarProjectRows";

const RECENT = "2026-10-20T12:00:00.000Z";

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    projectId: "project-1",
    title: overrides.id,
    agentKind: "codex",
    config: { model: "gpt-5.4" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    createdAt: RECENT,
    updatedAt: RECENT,
    ...overrides,
  };
}

function makeThreads(count: number, status: ThreadStatus = "idle"): Thread[] {
  return Array.from({ length: count }, (_, i) => makeThread({ id: `t-${i}`, status }));
}

function expectedThread(
  thread: Thread,
  threadIndex: number,
  options: Partial<Extract<SidebarRow, { kind: "thread" }>> = {},
): SidebarRow {
  return {
    kind: "thread",
    key: `thread:${thread.id}`,
    thread,
    threadIndex,
    group: "project-entries:project-1",
    showWorktreeBadge: true,
    showWorktreeFilesButton: false,
    ...options,
  };
}

describe("buildSidebarProjectRows", () => {
  describe("See more cap (manual)", () => {
    it("shows no See more when the list fits the limit", () => {
      const threads = makeThreads(10);
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "manual",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0),
        expectedThread(threads[1]!, 1),
        expectedThread(threads[2]!, 2),
        expectedThread(threads[3]!, 3),
        expectedThread(threads[4]!, 4),
        expectedThread(threads[5]!, 5),
        expectedThread(threads[6]!, 6),
        expectedThread(threads[7]!, 7),
        expectedThread(threads[8]!, 8),
        expectedThread(threads[9]!, 9),
      ]);
    });

    it("caps to the limit and reports the hidden count", () => {
      const threads = makeThreads(15);
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "manual",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0),
        expectedThread(threads[1]!, 1),
        expectedThread(threads[2]!, 2),
        expectedThread(threads[3]!, 3),
        expectedThread(threads[4]!, 4),
        expectedThread(threads[5]!, 5),
        expectedThread(threads[6]!, 6),
        expectedThread(threads[7]!, 7),
        expectedThread(threads[8]!, 8),
        expectedThread(threads[9]!, 9),
        { hiddenCount: 5, key: "see-more", kind: "see-more" },
      ]);
    });

    it("keeps pinned threads visible past the limit", () => {
      const threads = makeThreads(15);
      threads[14] = makeThread({ id: "pinned", starred: true });
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "manual",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[14]!, 0),
        expectedThread(threads[0]!, 1),
        expectedThread(threads[1]!, 2),
        expectedThread(threads[2]!, 3),
        expectedThread(threads[3]!, 4),
        expectedThread(threads[4]!, 5),
        expectedThread(threads[5]!, 6),
        expectedThread(threads[6]!, 7),
        expectedThread(threads[7]!, 8),
        expectedThread(threads[8]!, 9),
        { hiddenCount: 5, key: "see-more", kind: "see-more" },
      ]);
    });

    it("places the pinned gap after a whole pinned group", () => {
      const rowsFor = (projectThreads: Thread[]) =>
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads,
          collapsedWorktrees: { "/wt": false },
          sortMode: "updated",
          visibleLimit: 10,
        });
      const group = [
        makeThread({ id: "g1", starred: true, worktreePath: "/wt", worktreeBranch: "b" }),
        makeThread({ id: "g2", worktreePath: "/wt", worktreeBranch: "b" }),
      ];
      const rows = rowsFor([...group, makeThread({ id: "other" })]);
      const index = pinnedGapIndex(rows);
      expect(index).toBe(3);
      expect(rows[index!]).toMatchObject({ kind: "thread", thread: { id: "other" } });
      expect(pinnedGapIndex(rowsFor(group))).toBeNull();
      expect(pinnedGapIndex(rowsFor([makeThread({ id: "other" })]))).toBeNull();
    });

    it("counts an experiment's candidates as pinned together in manual order", () => {
      const experimentCandidateOrder = new Map([
        ["c0", 0],
        ["c1", 1],
      ]);
      const gapThreadId = (pinnedCandidate: string) => {
        const rows = buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: [
            makeThread({ id: "c0", groupId: "exp", starred: pinnedCandidate === "c0" }),
            makeThread({ id: "c1", groupId: "exp", starred: pinnedCandidate === "c1" }),
            makeThread({ id: "pinned", starred: true }),
            makeThread({ id: "other" }),
          ],
          collapsedWorktrees: {},
          sortMode: "manual",
          visibleLimit: 10,
          experimentCandidateOrder,
        });
        const row = rows[pinnedGapIndex(rows, experimentCandidateOrder) ?? -1];
        return row?.kind === "thread" ? row.thread.id : null;
      };
      expect(gapThreadId("c0")).toBe("other");
      expect(gapThreadId("c1")).toBe("other");
    });

    it("keeps actively-running threads visible past the limit", () => {
      const threads = makeThreads(15);
      threads[12] = makeThread({ id: "running", status: "working" });
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "manual",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0),
        expectedThread(threads[1]!, 1),
        expectedThread(threads[2]!, 2),
        expectedThread(threads[3]!, 3),
        expectedThread(threads[4]!, 4),
        expectedThread(threads[5]!, 5),
        expectedThread(threads[6]!, 6),
        expectedThread(threads[7]!, 7),
        expectedThread(threads[8]!, 8),
        expectedThread(threads[12]!, 12),
        { hiddenCount: 5, key: "see-more", kind: "see-more" },
      ]);
    });

    it("keeps threads with live background activity visible past the limit", () => {
      const threads = makeThreads(15);
      threads[12] = makeThread({ id: "background" });
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          liveBackgroundThreadIds: new Set(["background"]),
          sortMode: "manual",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0),
        expectedThread(threads[1]!, 1),
        expectedThread(threads[2]!, 2),
        expectedThread(threads[3]!, 3),
        expectedThread(threads[4]!, 4),
        expectedThread(threads[5]!, 5),
        expectedThread(threads[6]!, 6),
        expectedThread(threads[7]!, 7),
        expectedThread(threads[8]!, 8),
        expectedThread(threads[12]!, 12),
        { hiddenCount: 5, key: "see-more", kind: "see-more" },
      ]);
    });

    it("reveals the next chunk when the limit grows", () => {
      const threads = makeThreads(15);
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "manual",
          visibleLimit: 20,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0),
        expectedThread(threads[1]!, 1),
        expectedThread(threads[2]!, 2),
        expectedThread(threads[3]!, 3),
        expectedThread(threads[4]!, 4),
        expectedThread(threads[5]!, 5),
        expectedThread(threads[6]!, 6),
        expectedThread(threads[7]!, 7),
        expectedThread(threads[8]!, 8),
        expectedThread(threads[9]!, 9),
        expectedThread(threads[10]!, 10),
        expectedThread(threads[11]!, 11),
        expectedThread(threads[12]!, 12),
        expectedThread(threads[13]!, 13),
        expectedThread(threads[14]!, 14),
      ]);
    });
  });

  describe("See more cap (date sort)", () => {
    it("hides older idle threads behind See more before recent ones", () => {
      const threads = [
        makeThread({ id: "recent-0" }),
        makeThread({ id: "recent-1" }),
        makeThread({ id: "recent-2" }),
        makeThread({ id: "recent-3" }),
        makeThread({ id: "recent-4" }),
        makeThread({
          id: "old-0",
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z",
        }),
        makeThread({
          id: "old-1",
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z",
        }),
        makeThread({
          id: "old-2",
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z",
        }),
        makeThread({
          id: "old-3",
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z",
        }),
        makeThread({
          id: "old-4",
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z",
        }),
        makeThread({
          id: "old-5",
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z",
        }),
        makeThread({
          id: "old-6",
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z",
        }),
        makeThread({
          id: "old-7",
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z",
        }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0, { sortDisabled: true }),
        expectedThread(threads[1]!, 1, { sortDisabled: true }),
        expectedThread(threads[2]!, 2, { sortDisabled: true }),
        expectedThread(threads[3]!, 3, { sortDisabled: true }),
        expectedThread(threads[4]!, 4, { sortDisabled: true }),
        expectedThread(threads[5]!, 5, { sortDisabled: true }),
        expectedThread(threads[6]!, 6, { sortDisabled: true }),
        expectedThread(threads[7]!, 7, { sortDisabled: true }),
        expectedThread(threads[8]!, 8, { sortDisabled: true }),
        expectedThread(threads[9]!, 9, { sortDisabled: true }),
        { hiddenCount: 3, key: "see-more", kind: "see-more" },
      ]);
    });

    it("sinks done threads into a trailing Done section ordered by last update", () => {
      const threads = [
        makeThread({ id: "done-old", done: true, updatedAt: "2026-07-01T00:00:00.000Z" }),
        makeThread({ id: "live", updatedAt: "2026-07-10T00:00:00.000Z" }),
        makeThread({ id: "done-new", done: true, updatedAt: "2026-07-20T00:00:00.000Z" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: { "done:project-1": false },
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[1]!, 0, { sortDisabled: true }),
        {
          collapseKey: "done:project-1",
          collapsed: false,
          doneCount: 2,
          doneThreads: [threads[2]!, threads[0]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 2 } },
        },
        expectedThread(threads[2]!, 1, { sortDisabled: true }),
        expectedThread(threads[0]!, 2, { sortDisabled: true }),
      ]);
    });

    it("sinks done threads into a locked Done section in manual mode", () => {
      const threads = [
        makeThread({ id: "done-old", done: true, updatedAt: "2026-07-01T00:00:00.000Z" }),
        makeThread({ id: "live-1", updatedAt: "2026-07-02T00:00:00.000Z" }),
        makeThread({
          id: "done-starred",
          done: true,
          starred: true,
          updatedAt: "2020-01-01T00:00:00.000Z",
        }),
        makeThread({ id: "done-new", done: true, updatedAt: "2026-07-20T00:00:00.000Z" }),
        makeThread({ id: "live-2", starred: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "live-3", updatedAt: "2026-07-30T00:00:00.000Z" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: { "done:project-1": false },
          sortMode: "manual",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[4]!, 0),
        expectedThread(threads[1]!, 1),
        expectedThread(threads[5]!, 2),
        {
          collapseKey: "done:project-1",
          collapsed: false,
          doneCount: 3,
          doneThreads: [threads[3]!, threads[0]!, threads[2]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 3 } },
        },
        expectedThread(threads[3]!, 3, { sortDisabled: true }),
        expectedThread(threads[0]!, 4, { sortDisabled: true }),
        expectedThread(threads[2]!, 5, { sortDisabled: true }),
      ]);
    });

    it("hides done threads behind See more before live ones in manual mode", () => {
      const threads = [
        makeThread({ id: "done-0", done: true }),
        makeThread({ id: "done-1", done: true }),
        makeThread({ id: "done-2", done: true }),
        makeThread({ id: "live-0" }),
        makeThread({ id: "live-1" }),
        makeThread({ id: "live-2" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: { "done:project-1": false },
          sortMode: "manual",
          visibleLimit: 4,
        }),
      ).toEqual([
        expectedThread(threads[3]!, 0),
        expectedThread(threads[4]!, 1),
        expectedThread(threads[5]!, 2),
        {
          collapseKey: "done:project-1",
          collapsed: false,
          doneCount: 3,
          doneThreads: [threads[0]!, threads[1]!, threads[2]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 3 } },
        },
        expectedThread(threads[0]!, 3, { sortDisabled: true }),
        { hiddenCount: 2, key: "see-more", kind: "see-more" },
      ]);
    });

    it("keeps a worktree group live while one member is unfinished", () => {
      const threads = [
        makeThread({
          id: "wt-done",
          done: true,
          worktreeBranch: "feature",
          worktreePath: "/repo/wt",
        }),
        makeThread({ id: "wt-live", worktreeBranch: "feature", worktreePath: "/repo/wt" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        {
          entryIndex: 0,
          group: {
            kind: "worktree",
            threads: [threads[0]!, threads[1]!],
            worktreeBranch: "feature",
            worktreePath: "/repo/wt",
          },
          key: "wt:/repo/wt",
          kind: "worktree-group",
          liveBackgroundThreadIds: new Set<string>(),
          sortDisabled: true,
          sortableGroup: "project-entries:project-1",
        },
      ]);
    });

    it("moves an entirely Done worktree group under the Done header", () => {
      const threads = [
        makeThread({
          id: "wt-done-1",
          done: true,
          worktreeBranch: "feature",
          worktreePath: "/repo/wt",
        }),
        makeThread({
          id: "wt-done-2",
          done: true,
          worktreeBranch: "feature",
          worktreePath: "/repo/wt",
        }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: { "done:project-1": false },
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        {
          collapseKey: "done:project-1",
          collapsed: false,
          doneCount: 2,
          doneThreads: [threads[0]!, threads[1]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 2 } },
        },
        {
          entryIndex: 0,
          group: {
            kind: "worktree",
            threads: [threads[0]!, threads[1]!],
            worktreeBranch: "feature",
            worktreePath: "/repo/wt",
          },
          key: "wt:/repo/wt",
          kind: "worktree-group",
          liveBackgroundThreadIds: new Set<string>(),
          sortDisabled: true,
          sortableGroup: "project-entries:project-1",
        },
      ]);
    });

    it("carries live background thread ids to worktree group rows", () => {
      const threads = [
        makeThread({ id: "wt-live", worktreeBranch: "feature", worktreePath: "/repo/wt" }),
        makeThread({ id: "wt-idle", worktreeBranch: "feature", worktreePath: "/repo/wt" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          liveBackgroundThreadIds: new Set(["wt-live"]),
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        {
          entryIndex: 0,
          group: {
            kind: "worktree",
            threads: [threads[0]!, threads[1]!],
            worktreeBranch: "feature",
            worktreePath: "/repo/wt",
          },
          key: "wt:/repo/wt",
          kind: "worktree-group",
          liveBackgroundThreadIds: new Set(["wt-live"]),
          sortDisabled: true,
          sortableGroup: "project-entries:project-1",
        },
      ]);
    });

    it("marks the endpoints of an expanded group's child rail", () => {
      const threads = [
        makeThread({ id: "wt-first", worktreeBranch: "feature", worktreePath: "/repo/wt" }),
        makeThread({ id: "wt-second", worktreeBranch: "feature", worktreePath: "/repo/wt" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: { "/repo/wt": false },
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        {
          entryIndex: 0,
          group: {
            kind: "worktree",
            threads: [threads[0]!, threads[1]!],
            worktreeBranch: "feature",
            worktreePath: "/repo/wt",
          },
          key: "wt:/repo/wt",
          kind: "worktree-group",
          liveBackgroundThreadIds: new Set<string>(),
          sortDisabled: true,
          sortableGroup: "project-entries:project-1",
        },
        expectedThread(threads[0]!, 0, {
          firstInGroup: true,
          inGroup: true,
          lastInGroup: false,
          key: "wt:/repo/wt:thread:wt-first",
          group: "wt:/repo/wt",
          showWorktreeBadge: false,
        }),
        expectedThread(threads[1]!, 1, {
          firstInGroup: false,
          inGroup: true,
          lastInGroup: true,
          key: "wt:/repo/wt:thread:wt-second",
          group: "wt:/repo/wt",
          showWorktreeBadge: false,
        }),
      ]);
    });

    it("hides done threads behind See more before live ones", () => {
      const threads = [
        makeThread({ id: "live-0" }),
        makeThread({ id: "live-1" }),
        makeThread({ id: "live-2" }),
        makeThread({ id: "live-3" }),
        makeThread({ id: "live-4" }),
        makeThread({ id: "live-5" }),
        makeThread({ id: "live-6" }),
        makeThread({ id: "live-7" }),
        makeThread({ id: "done-0", done: true }),
        makeThread({ id: "done-1", done: true }),
        makeThread({ id: "done-2", done: true }),
        makeThread({ id: "done-3", done: true }),
        makeThread({ id: "done-4", done: true }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: { "done:project-1": false },
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0, { sortDisabled: true }),
        expectedThread(threads[1]!, 1, { sortDisabled: true }),
        expectedThread(threads[2]!, 2, { sortDisabled: true }),
        expectedThread(threads[3]!, 3, { sortDisabled: true }),
        expectedThread(threads[4]!, 4, { sortDisabled: true }),
        expectedThread(threads[5]!, 5, { sortDisabled: true }),
        expectedThread(threads[6]!, 6, { sortDisabled: true }),
        expectedThread(threads[7]!, 7, { sortDisabled: true }),
        {
          collapseKey: "done:project-1",
          collapsed: false,
          doneCount: 5,
          doneThreads: [threads[8]!, threads[9]!, threads[10]!, threads[11]!, threads[12]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 5 } },
        },
        expectedThread(threads[8]!, 8, { sortDisabled: true }),
        expectedThread(threads[9]!, 9, { sortDisabled: true }),
        { hiddenCount: 3, key: "see-more", kind: "see-more" },
      ]);
    });

    it("excludes experiment candidates from the Done batch action", () => {
      const threads = [
        makeThread({ id: "ordinary", done: true }),
        makeThread({ id: "candidate-1", done: true, groupId: "experiment-1" }),
        makeThread({ id: "candidate-2", done: true, groupId: "experiment-1" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          experimentCandidateOrder: new Map([
            ["candidate-1", 0],
            ["candidate-2", 1],
          ]),
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        {
          collapseKey: "done:project-1",
          collapsed: true,
          doneCount: 3,
          doneThreads: [threads[0]!],
          hasProtectedDoneThreads: true,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 3 } },
        },
      ]);
    });

    it("shows experiment candidates when the group is expanded", () => {
      const threads = [
        makeThread({ id: "candidate-1", groupId: "experiment-1", groupName: "Experiment" }),
        makeThread({ id: "candidate-2", groupId: "experiment-1", groupName: "Experiment" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        {
          entry: {
            group: {
              groupId: "experiment-1",
              groupName: "Experiment",
              kind: "default",
              threads: [threads[0]!, threads[1]!],
            },
            kind: "thread-group",
          },
          key: "group:experiment-1",
          kind: "thread-group",
        },
        expectedThread(threads[0]!, 0, {
          firstInGroup: true,
          inGroup: true,
          lastInGroup: false,
          sortDisabled: true,
          key: "group:experiment-1:thread:candidate-1",
          group: "group:experiment-1",
          showWorktreeBadge: false,
        }),
        expectedThread(threads[1]!, 1, {
          firstInGroup: false,
          inGroup: true,
          lastInGroup: true,
          sortDisabled: true,
          key: "group:experiment-1:thread:candidate-2",
          group: "group:experiment-1",
          showWorktreeBadge: false,
        }),
      ]);
    });

    it("hides experiment candidates under a collapsed group", () => {
      const threads = [
        makeThread({ id: "candidate-1", groupId: "experiment-1", groupName: "Experiment" }),
        makeThread({ id: "candidate-2", groupId: "experiment-1", groupName: "Experiment" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: { "group:experiment-1": true },
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        {
          entry: {
            group: {
              groupId: "experiment-1",
              groupName: "Experiment",
              kind: "default",
              threads: [threads[0]!, threads[1]!],
            },
            kind: "thread-group",
          },
          key: "group:experiment-1",
          kind: "thread-group",
        },
      ]);
    });

    it("keeps worktree controls on threads nested in a thread group", () => {
      const threads = [
        makeThread({
          id: "candidate-1",
          groupId: "experiment-1",
          worktreeBranch: "experiment/candidate-1",
          worktreePath: "/repo/candidate-1",
        }),
        makeThread({
          id: "candidate-2",
          groupId: "experiment-1",
          worktreeBranch: "experiment/candidate-2",
          worktreePath: "/repo/candidate-2",
        }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        {
          entry: {
            group: {
              groupId: "experiment-1",
              groupName: "candidate-1",
              kind: "default",
              threads: [threads[0]!, threads[1]!],
            },
            kind: "thread-group",
          },
          key: "group:experiment-1",
          kind: "thread-group",
        },
        expectedThread(threads[0]!, 0, {
          firstInGroup: true,
          inGroup: true,
          lastInGroup: false,
          sortDisabled: true,
          key: "group:experiment-1:thread:candidate-1",
          group: "group:experiment-1",
          showWorktreeFilesButton: true,
        }),
        expectedThread(threads[1]!, 1, {
          firstInGroup: false,
          inGroup: true,
          lastInGroup: true,
          sortDisabled: true,
          key: "group:experiment-1:thread:candidate-2",
          group: "group:experiment-1",
          showWorktreeFilesButton: true,
        }),
      ]);
    });

    it("uses experiment candidate order instead of thread recency inside the group", () => {
      const threads = [
        makeThread({
          id: "candidate-3",
          groupId: "experiment-1",
          groupName: "Experiment",
          updatedAt: "2026-07-15T00:03:00.000Z",
        }),
        makeThread({
          id: "candidate-2",
          groupId: "experiment-1",
          groupName: "Experiment",
          updatedAt: "2026-07-15T00:02:00.000Z",
        }),
        makeThread({
          id: "candidate-1",
          groupId: "experiment-1",
          groupName: "Experiment",
          updatedAt: "2026-07-15T00:01:00.000Z",
        }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          experimentCandidateOrder: new Map([
            ["candidate-1", 0],
            ["candidate-2", 1],
            ["candidate-3", 2],
          ]),
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        {
          entry: {
            group: {
              groupId: "experiment-1",
              groupName: "Experiment",
              kind: "default",
              threads: [threads[0]!, threads[1]!, threads[2]!],
            },
            kind: "thread-group",
          },
          key: "group:experiment-1",
          kind: "thread-group",
        },
        expectedThread(threads[2]!, 0, {
          firstInGroup: true,
          inGroup: true,
          lastInGroup: false,
          sortDisabled: true,
          key: "group:experiment-1:thread:candidate-1",
          group: "group:experiment-1",
          showWorktreeBadge: false,
        }),
        expectedThread(threads[1]!, 1, {
          firstInGroup: false,
          inGroup: true,
          lastInGroup: false,
          sortDisabled: true,
          key: "group:experiment-1:thread:candidate-2",
          group: "group:experiment-1",
          showWorktreeBadge: false,
        }),
        expectedThread(threads[0]!, 2, {
          firstInGroup: false,
          inGroup: true,
          lastInGroup: true,
          sortDisabled: true,
          key: "group:experiment-1:thread:candidate-3",
          group: "group:experiment-1",
          showWorktreeBadge: false,
        }),
      ]);
    });

    it("preserves experiment candidate order in manual mode", () => {
      const threads = [
        makeThread({ id: "candidate-3", groupId: "experiment-1", groupName: "Experiment" }),
        makeThread({ id: "candidate-2", groupId: "experiment-1", groupName: "Experiment" }),
        makeThread({ id: "candidate-1", groupId: "experiment-1", groupName: "Experiment" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          experimentCandidateOrder: new Map([
            ["candidate-1", 0],
            ["candidate-2", 1],
            ["candidate-3", 2],
          ]),
          sortMode: "manual",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[2]!, 0),
        expectedThread(threads[1]!, 1),
        expectedThread(threads[0]!, 2),
      ]);
    });
  });

  describe("collapsible Done section", () => {
    it("collapses Done by default and keeps only its header", () => {
      const threads = [makeThread({ id: "live" }), makeThread({ id: "done-1", done: true })];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0, { sortDisabled: true }),
        {
          collapseKey: "done:project-1",
          collapsed: true,
          doneCount: 1,
          doneThreads: [threads[1]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 1 } },
        },
      ]);
    });

    it("leaves collapsed done threads out of the See more count", () => {
      const threads = [
        makeThread({ id: "live-0" }),
        makeThread({ id: "live-1" }),
        makeThread({ id: "live-2" }),
        makeThread({ id: "live-3" }),
        makeThread({ id: "live-4" }),
        makeThread({ id: "live-5" }),
        makeThread({ id: "live-6" }),
        makeThread({ id: "live-7" }),
        makeThread({ id: "done-0", done: true }),
        makeThread({ id: "done-1", done: true }),
        makeThread({ id: "done-2", done: true }),
        makeThread({ id: "done-3", done: true }),
        makeThread({ id: "done-4", done: true }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0, { sortDisabled: true }),
        expectedThread(threads[1]!, 1, { sortDisabled: true }),
        expectedThread(threads[2]!, 2, { sortDisabled: true }),
        expectedThread(threads[3]!, 3, { sortDisabled: true }),
        expectedThread(threads[4]!, 4, { sortDisabled: true }),
        expectedThread(threads[5]!, 5, { sortDisabled: true }),
        expectedThread(threads[6]!, 6, { sortDisabled: true }),
        expectedThread(threads[7]!, 7, { sortDisabled: true }),
        {
          collapseKey: "done:project-1",
          collapsed: true,
          doneCount: 5,
          doneThreads: [threads[8]!, threads[9]!, threads[10]!, threads[11]!, threads[12]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 5 } },
        },
      ]);
    });

    it("counts every done thread, including each member of a done worktree group", () => {
      const threads = [
        makeThread({
          id: "wt-done-1",
          done: true,
          worktreeBranch: "feature",
          worktreePath: "/repo/wt",
        }),
        makeThread({
          id: "wt-done-2",
          done: true,
          worktreeBranch: "feature",
          worktreePath: "/repo/wt",
        }),
        makeThread({ id: "done-1", done: true }),
        makeThread({ id: "live" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[3]!, 0, { sortDisabled: true }),
        {
          collapseKey: "done:project-1",
          collapsed: true,
          doneCount: 3,
          doneThreads: [threads[0]!, threads[1]!, threads[2]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 3 } },
        },
      ]);
    });

    it("keeps the open done thread visible under the collapsed header", () => {
      const threads = [
        makeThread({ id: "live" }),
        makeThread({ id: "done-1", done: true }),
        makeThread({ id: "done-2", done: true }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          openThreadIds: new Set(["done-2"]),
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0, { sortDisabled: true }),
        {
          collapseKey: "done:project-1",
          collapsed: true,
          doneCount: 2,
          doneThreads: [threads[1]!, threads[2]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 2 } },
        },
        expectedThread(threads[2]!, 1, { sortDisabled: true }),
      ]);
    });

    it("lists done threads when every group is forced open for keyboard navigation", () => {
      const threads = [makeThread({ id: "live" }), makeThread({ id: "done-1", done: true })];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          expandAllGroups: true,
          sortMode: "updated",
          visibleLimit: 9007199254740991,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0, { sortDisabled: true }),
        {
          collapseKey: "done:project-1",
          collapsed: false,
          doneCount: 1,
          doneThreads: [threads[1]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 1 } },
        },
        expectedThread(threads[1]!, 1, { sortDisabled: true }),
      ]);
    });

    it("keeps the expanded Done header when every done thread is behind See more", () => {
      const threads = [
        makeThread({ id: "live-0" }),
        makeThread({ id: "live-1" }),
        makeThread({ id: "live-2" }),
        makeThread({ id: "live-3" }),
        makeThread({ id: "live-4" }),
        makeThread({ id: "live-5" }),
        makeThread({ id: "live-6" }),
        makeThread({ id: "live-7" }),
        makeThread({ id: "live-8" }),
        makeThread({ id: "live-9" }),
        makeThread({ id: "live-10" }),
        makeThread({ id: "live-11" }),
        makeThread({ id: "done-0", done: true }),
        makeThread({ id: "done-1", done: true }),
        makeThread({ id: "done-2", done: true }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: { "done:project-1": false },
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0, { sortDisabled: true }),
        expectedThread(threads[1]!, 1, { sortDisabled: true }),
        expectedThread(threads[2]!, 2, { sortDisabled: true }),
        expectedThread(threads[3]!, 3, { sortDisabled: true }),
        expectedThread(threads[4]!, 4, { sortDisabled: true }),
        expectedThread(threads[5]!, 5, { sortDisabled: true }),
        expectedThread(threads[6]!, 6, { sortDisabled: true }),
        expectedThread(threads[7]!, 7, { sortDisabled: true }),
        expectedThread(threads[8]!, 8, { sortDisabled: true }),
        expectedThread(threads[9]!, 9, { sortDisabled: true }),
        {
          collapseKey: "done:project-1",
          collapsed: false,
          doneCount: 3,
          doneThreads: [threads[12]!, threads[13]!, threads[14]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 3 } },
        },
        { hiddenCount: 5, key: "see-more", kind: "see-more" },
      ]);
    });

    it("puts See more above a collapsed Done header", () => {
      const threads = [
        makeThread({ id: "live-0" }),
        makeThread({ id: "live-1" }),
        makeThread({ id: "live-2" }),
        makeThread({ id: "live-3" }),
        makeThread({ id: "live-4" }),
        makeThread({ id: "live-5" }),
        makeThread({ id: "live-6" }),
        makeThread({ id: "live-7" }),
        makeThread({ id: "live-8" }),
        makeThread({ id: "live-9" }),
        makeThread({ id: "live-10" }),
        makeThread({ id: "live-11" }),
        makeThread({ id: "done-1", done: true }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0, { sortDisabled: true }),
        expectedThread(threads[1]!, 1, { sortDisabled: true }),
        expectedThread(threads[2]!, 2, { sortDisabled: true }),
        expectedThread(threads[3]!, 3, { sortDisabled: true }),
        expectedThread(threads[4]!, 4, { sortDisabled: true }),
        expectedThread(threads[5]!, 5, { sortDisabled: true }),
        expectedThread(threads[6]!, 6, { sortDisabled: true }),
        expectedThread(threads[7]!, 7, { sortDisabled: true }),
        expectedThread(threads[8]!, 8, { sortDisabled: true }),
        expectedThread(threads[9]!, 9, { sortDisabled: true }),
        { hiddenCount: 2, key: "see-more", kind: "see-more" },
        {
          collapseKey: "done:project-1",
          collapsed: true,
          doneCount: 1,
          doneThreads: [threads[12]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 1 } },
        },
      ]);
    });

    it("keeps an open done thread under a collapsed header out of the main page", () => {
      const threads = [
        makeThread({ id: "live-0" }),
        makeThread({ id: "live-1" }),
        makeThread({ id: "live-2" }),
        makeThread({ id: "live-3" }),
        makeThread({ id: "live-4" }),
        makeThread({ id: "live-5" }),
        makeThread({ id: "live-6" }),
        makeThread({ id: "live-7" }),
        makeThread({ id: "live-8" }),
        makeThread({ id: "live-9" }),
        makeThread({ id: "done-open", done: true }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          openThreadIds: new Set(["done-open"]),
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0, { sortDisabled: true }),
        expectedThread(threads[1]!, 1, { sortDisabled: true }),
        expectedThread(threads[2]!, 2, { sortDisabled: true }),
        expectedThread(threads[3]!, 3, { sortDisabled: true }),
        expectedThread(threads[4]!, 4, { sortDisabled: true }),
        expectedThread(threads[5]!, 5, { sortDisabled: true }),
        expectedThread(threads[6]!, 6, { sortDisabled: true }),
        expectedThread(threads[7]!, 7, { sortDisabled: true }),
        expectedThread(threads[8]!, 8, { sortDisabled: true }),
        expectedThread(threads[9]!, 9, { sortDisabled: true }),
        {
          collapseKey: "done:project-1",
          collapsed: true,
          doneCount: 1,
          doneThreads: [threads[10]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 1 } },
        },
        expectedThread(threads[10]!, 10, { sortDisabled: true }),
      ]);
    });
  });

  describe("separately paged Done section", () => {
    it("keeps done threads out of the main page even when expanded", () => {
      const threads = [
        makeThread({ id: "live-0" }),
        makeThread({ id: "live-1" }),
        makeThread({ id: "live-2" }),
        makeThread({ id: "live-3" }),
        makeThread({ id: "live-4" }),
        makeThread({ id: "live-5" }),
        makeThread({ id: "live-6" }),
        makeThread({ id: "live-7" }),
        makeThread({ id: "live-8" }),
        makeThread({ id: "live-9" }),
        makeThread({ id: "live-10" }),
        makeThread({ id: "live-11" }),
        makeThread({ id: "done-0", done: true }),
        makeThread({ id: "done-1", done: true }),
        makeThread({ id: "done-2", done: true }),
        makeThread({ id: "done-3", done: true }),
        makeThread({ id: "done-4", done: true }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: { "done:project-1": false },
          doneVisibleLimit: 20,
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0, { sortDisabled: true }),
        expectedThread(threads[1]!, 1, { sortDisabled: true }),
        expectedThread(threads[2]!, 2, { sortDisabled: true }),
        expectedThread(threads[3]!, 3, { sortDisabled: true }),
        expectedThread(threads[4]!, 4, { sortDisabled: true }),
        expectedThread(threads[5]!, 5, { sortDisabled: true }),
        expectedThread(threads[6]!, 6, { sortDisabled: true }),
        expectedThread(threads[7]!, 7, { sortDisabled: true }),
        expectedThread(threads[8]!, 8, { sortDisabled: true }),
        expectedThread(threads[9]!, 9, { sortDisabled: true }),
        { hiddenCount: 2, key: "see-more", kind: "see-more" },
        {
          collapseKey: "done:project-1",
          collapsed: false,
          doneCount: 5,
          doneThreads: [threads[12]!, threads[13]!, threads[14]!, threads[15]!, threads[16]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 5 } },
        },
        expectedThread(threads[12]!, 10, { sortDisabled: true }),
        expectedThread(threads[13]!, 11, { sortDisabled: true }),
        expectedThread(threads[14]!, 12, { sortDisabled: true }),
        expectedThread(threads[15]!, 13, { sortDisabled: true }),
        expectedThread(threads[16]!, 14, { sortDisabled: true }),
      ]);
    });

    it("pages done threads with their own See more row after them", () => {
      const threads = [
        makeThread({ id: "live" }),
        makeThread({ id: "done-0", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-1", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-2", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-3", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-4", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-5", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-6", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-7", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-8", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-9", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-10", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-11", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-12", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-13", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-14", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-15", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-16", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-17", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-18", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-19", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-20", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-21", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-22", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-23", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeThread({ id: "done-24", done: true, updatedAt: "2020-01-01T00:00:00.000Z" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: { "done:project-1": false },
          doneVisibleLimit: 20,
          sortMode: "updated",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0, { sortDisabled: true }),
        {
          collapseKey: "done:project-1",
          collapsed: false,
          doneCount: 25,
          doneThreads: [
            threads[1]!,
            threads[2]!,
            threads[3]!,
            threads[4]!,
            threads[5]!,
            threads[6]!,
            threads[7]!,
            threads[8]!,
            threads[9]!,
            threads[10]!,
            threads[11]!,
            threads[12]!,
            threads[13]!,
            threads[14]!,
            threads[15]!,
            threads[16]!,
            threads[17]!,
            threads[18]!,
            threads[19]!,
            threads[20]!,
            threads[21]!,
            threads[22]!,
            threads[23]!,
            threads[24]!,
            threads[25]!,
          ],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 25 } },
        },
        expectedThread(threads[1]!, 1, { sortDisabled: true }),
        expectedThread(threads[2]!, 2, { sortDisabled: true }),
        expectedThread(threads[3]!, 3, { sortDisabled: true }),
        expectedThread(threads[4]!, 4, { sortDisabled: true }),
        expectedThread(threads[5]!, 5, { sortDisabled: true }),
        expectedThread(threads[6]!, 6, { sortDisabled: true }),
        expectedThread(threads[7]!, 7, { sortDisabled: true }),
        expectedThread(threads[8]!, 8, { sortDisabled: true }),
        expectedThread(threads[9]!, 9, { sortDisabled: true }),
        expectedThread(threads[10]!, 10, { sortDisabled: true }),
        expectedThread(threads[11]!, 11, { sortDisabled: true }),
        expectedThread(threads[12]!, 12, { sortDisabled: true }),
        expectedThread(threads[13]!, 13, { sortDisabled: true }),
        expectedThread(threads[14]!, 14, { sortDisabled: true }),
        expectedThread(threads[15]!, 15, { sortDisabled: true }),
        expectedThread(threads[16]!, 16, { sortDisabled: true }),
        expectedThread(threads[17]!, 17, { sortDisabled: true }),
        expectedThread(threads[18]!, 18, { sortDisabled: true }),
        expectedThread(threads[19]!, 19, { sortDisabled: true }),
        expectedThread(threads[20]!, 20, { sortDisabled: true }),
        { hiddenCount: 5, key: "done-see-more", kind: "see-more", section: "done" },
      ]);
    });
  });

  describe("threads locked in place (manual)", () => {
    it("keeps a thread that can't be reordered in its place but locks its row", () => {
      const threads = [
        makeThread({ id: "a" }),
        makeThread({ id: "locked" }),
        makeThread({ id: "b" }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          canReorderThread: (thread) => thread.id !== "locked",
          collapsedWorktrees: {},
          sortMode: "manual",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0),
        expectedThread(threads[1]!, 1, { sortDisabled: true }),
        expectedThread(threads[2]!, 2),
      ]);
    });
  });

  describe("Done section in manual mode", () => {
    it("collapses Done by default, counts it and leaves it out of the page", () => {
      const threads = [
        makeThread({ id: "live-0" }),
        makeThread({ id: "live-1" }),
        makeThread({ id: "live-2" }),
        makeThread({ id: "live-3" }),
        makeThread({ id: "live-4" }),
        makeThread({ id: "live-5" }),
        makeThread({ id: "live-6" }),
        makeThread({ id: "live-7" }),
        makeThread({ id: "live-8" }),
        makeThread({ id: "live-9" }),
        makeThread({ id: "done-0", done: true }),
        makeThread({ id: "done-1", done: true }),
        makeThread({ id: "done-2", done: true }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          sortMode: "manual",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0),
        expectedThread(threads[1]!, 1),
        expectedThread(threads[2]!, 2),
        expectedThread(threads[3]!, 3),
        expectedThread(threads[4]!, 4),
        expectedThread(threads[5]!, 5),
        expectedThread(threads[6]!, 6),
        expectedThread(threads[7]!, 7),
        expectedThread(threads[8]!, 8),
        expectedThread(threads[9]!, 9),
        {
          collapseKey: "done:project-1",
          collapsed: true,
          doneCount: 3,
          doneThreads: [threads[10]!, threads[11]!, threads[12]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 3 } },
        },
      ]);
    });

    it("keeps the open done thread visible and locked under the collapsed header", () => {
      const threads = [
        makeThread({ id: "live" }),
        makeThread({ id: "done-1", done: true }),
        makeThread({ id: "done-2", done: true }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: {},
          openThreadIds: new Set(["done-2"]),
          sortMode: "manual",
          visibleLimit: 10,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0),
        {
          collapseKey: "done:project-1",
          collapsed: true,
          doneCount: 2,
          doneThreads: [threads[1]!, threads[2]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 2 } },
        },
        expectedThread(threads[2]!, 1, { sortDisabled: true }),
      ]);
    });

    it("pages done threads on their own when the list pins Done", () => {
      const threads = [
        makeThread({ id: "live-0" }),
        makeThread({ id: "live-1" }),
        makeThread({ id: "live-2" }),
        makeThread({ id: "done-0", done: true }),
        makeThread({ id: "done-1", done: true }),
        makeThread({ id: "done-2", done: true }),
        makeThread({ id: "done-3", done: true }),
      ];
      expect(
        buildSidebarProjectRows({
          projectId: "project-1",
          projectThreads: threads,
          collapsedWorktrees: { "done:project-1": false },
          doneVisibleLimit: 3,
          sortMode: "manual",
          visibleLimit: 2,
        }),
      ).toEqual([
        expectedThread(threads[0]!, 0),
        expectedThread(threads[1]!, 1),
        { hiddenCount: 1, key: "see-more", kind: "see-more" },
        {
          collapseKey: "done:project-1",
          collapsed: false,
          doneCount: 4,
          doneThreads: [threads[3]!, threads[4]!, threads[5]!, threads[6]!],
          hasProtectedDoneThreads: false,
          key: "done-label",
          kind: "section-label",
          label: { id: "kRANTb", message: "Done ({doneCount})", values: { doneCount: 4 } },
        },
        expectedThread(threads[3]!, 3, { sortDisabled: true }),
        expectedThread(threads[4]!, 4, { sortDisabled: true }),
        expectedThread(threads[5]!, 5, { sortDisabled: true }),
        { hiddenCount: 1, key: "done-see-more", kind: "see-more", section: "done" },
      ]);
    });
  });
});
