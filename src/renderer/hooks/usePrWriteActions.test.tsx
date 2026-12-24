import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ForgeRepository, PrData, PrDetails } from "@/shared/contracts";
import { ghMergePrAtHeadPayloadSchema } from "@/shared/contracts";
import { msg } from "@/shared/messages";
import type { IpcProcedurePayload } from "@/shared/ipc";
import { reviewClient } from "@/renderer/utils/forgeReviews";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePrWriteActions } from "./usePrWriteActions";

const {
  bridgeMock,
  setPrMergeMethodMock,
  syncMergedPrBaseMock,
  toastDangerMock,
  toastSuccessMock,
  toastInfoMock,
} = vi.hoisted(() => ({
  bridgeMock: {
    ghMergePr: vi.fn<() => Promise<void>>(),
    ghMergePrAtHead: vi.fn<(input: IpcProcedurePayload<"ghMergePrAtHead">) => Promise<void>>(),
    forgeMergePr: vi.fn<() => Promise<void>>(),
    forgeMergePrAtHead:
      vi.fn<(input: IpcProcedurePayload<"forgeMergePrAtHead">) => Promise<void>>(),
    forgeGetPrDetails: vi.fn<() => Promise<unknown>>(),
    forgeClosePr: vi.fn<() => Promise<void>>(),
    forgeReopenPr: vi.fn<() => Promise<void>>(),
    forgeConvertPrToDraft: vi.fn<() => Promise<void>>(),
    forgeMarkPrReady: vi.fn<() => Promise<void>>(),
    forgeUpdatePrBranch: vi.fn<() => Promise<void>>(),
    forgeEnqueuePr: vi.fn<() => Promise<void>>(),
    forgeDequeuePr: vi.fn<() => Promise<void>>(),
    forgeGetPrStack: vi.fn<() => Promise<{ stack: unknown }>>(),
    forgeLinkPrStack: vi.fn<() => Promise<{ stack: unknown }>>(),
    forgeRestackPr: vi.fn<() => Promise<{ stack: unknown; updatedCount: number }>>(),
    forgeMergePrStack: vi.fn<
      () => Promise<{
        status: string;
        completedNumbers: number[];
        queuedNumber?: number;
      }>
    >(),
    forgeEditPr: vi.fn<(input: IpcProcedurePayload<"forgeEditPr">) => Promise<void>>(),
    gitFetch: vi.fn<() => Promise<void>>(),
    getGitStatus: vi.fn<() => Promise<{ tracking: string; behind: number }>>(),
    gitPull: vi.fn<() => Promise<void>>(),
    gitPullRebase: vi.fn<() => Promise<void>>(),
  },
  setPrMergeMethodMock: vi.fn<(method: string) => void>(),
  syncMergedPrBaseMock: vi.fn<(projectId: string, pr: PrData) => Promise<void>>(),
  toastDangerMock:
    vi.fn<(message: string, options?: { actionProps: { onPress: () => void } }) => void>(),
  toastSuccessMock: vi.fn<(message: string) => void>(),
  toastInfoMock: vi.fn<(message: string) => void>(),
}));

vi.mock("@heroui/react", () => ({
  toast: { danger: toastDangerMock, info: toastInfoMock, success: toastSuccessMock },
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridgeMock,
}));

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  useSharedSettings: {
    getState: () => ({ setPrMergeMethod: setPrMergeMethodMock }),
  },
}));

vi.mock("@/renderer/state/prMergeBaseSync", () => ({
  syncMergedPrBase: (projectId: string, pr: PrData) => syncMergedPrBaseMock(projectId, pr),
}));

const openPr: PrData = {
  number: 7,
  state: "open",
  title: "Land the thing",
  url: "https://github.com/owner/repo/pull/7",
  baseBranch: "main",
  isDraft: false,
  checksStatus: "SUCCESS",
  updatedAt: "2026-07-20T00:00:00.000Z",
};
const source: ForgeRepository = {
  forge: "gitlab",
  host: "https://git.example",
  repository: "team/app",
  remote: "origin",
  account: { forge: "gitlab", host: "https://git.example", login: "alice" },
  capabilities: {
    mergeMethods: ["merge", "squash"],
    reviewDecisions: ["approve", "comment"],
    draft: true,
    reopen: true,
    updateBranch: false,
    rebaseBranch: true,
    edit: true,
    checks: true,
    reviewThreads: true,
    expectedHeadMerge: true,
    autoMerge: true,
    autoFix: true,
    adminMerge: false,
  },
};

const reviewDetails: PrDetails = {
  number: 7,
  title: "Land the thing",
  body: "",
  baseBranch: "main",
  headBranch: "feature",
  additions: 0,
  deletions: 0,
  changedFiles: 0,
  comments: [],
  reviews: [],
  commits: [],
  checks: [],
  source,
};

const bitbucketSource: ForgeRepository = {
  ...source,
  forge: "bitbucket",
  host: "https://bitbucket.org",
  account: { forge: "bitbucket", host: "https://bitbucket.org", login: "alice" },
  capabilities: { ...source.capabilities, expectedHeadMerge: false, autoMerge: false },
};

const replacementSources: { change: string; source: ForgeRepository }[] = [
  { change: "account", source: { ...source, account: { ...source.account!, login: "bob" } } },
  {
    change: "host",
    source: {
      ...source,
      host: "https://other.example",
      account: { ...source.account!, host: "https://other.example" },
    },
  },
  { change: "repository", source: { ...source, repository: "other/app" } },
];

function prepareReplacement(pr: PrData, details: PrDetails) {
  const replacementPr = structuredClone(pr);
  const replacementDetails = structuredClone(details);
  const expectedPr: Readonly<PrData> = structuredClone(replacementPr);
  const expectedDetails: Readonly<PrDetails> = structuredClone(replacementDetails);
  return { replacementPr, replacementDetails, expectedPr, expectedDetails };
}

describe("usePrWriteActions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    bridgeMock.ghMergePr.mockResolvedValue(undefined);
    bridgeMock.ghMergePrAtHead.mockResolvedValue(undefined);
    bridgeMock.forgeMergePr.mockResolvedValue(undefined);
    bridgeMock.forgeMergePrAtHead.mockResolvedValue(undefined);
    syncMergedPrBaseMock.mockResolvedValue(undefined);
    useGitStore.setState({ prData: { "__branchname:p1:feature": openPr }, prDetails: {} });
  });

  it("syncs the base checkout after a direct merge without a matching worktree thread", async () => {
    const onRefresh = vi.fn<() => void>();
    const { result } = renderHook(() =>
      usePrWriteActions({
        projectLocation: { kind: "posix", path: "/repo" },
        projectId: "p1",
        prKey: "__branchname:p1:feature",
        onRefresh,
      }),
    );

    await act(() => result.current.handleMergePr("squash"));

    expect(syncMergedPrBaseMock).toHaveBeenCalledWith("p1", { ...openPr, state: "merged" });
    expect(useGitStore.getState().prData["__branchname:p1:feature"]?.state).toBe("merged");
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it.each(["queued", "readback-failure"])(
    "keeps a successful %s merge request pending without repeating it",
    async (state) => {
      const scopedPr = { ...openPr, source, headSha: "a".repeat(40) };
      useGitStore.setState({ prData: { "__branchname:p1:feature": scopedPr } });
      bridgeMock.forgeMergePrAtHead.mockResolvedValue(undefined);
      if (state === "queued")
        bridgeMock.forgeGetPrDetails.mockResolvedValue({
          pr: scopedPr,
          details: reviewDetails,
        });
      else bridgeMock.forgeGetPrDetails.mockRejectedValue(new Error("readback unavailable"));
      const onRefresh = vi.fn<() => void>();
      const { result } = renderHook(() =>
        usePrWriteActions({
          projectLocation: { kind: "posix", path: "/repo" },
          projectId: "p1",
          prKey: "__branchname:p1:feature",
          onRefresh,
        }),
      );
      await act(() => result.current.handleMergePr("squash"));
      expect(bridgeMock.forgeMergePrAtHead).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          expectedHeadSha: scopedPr.headSha,
          forgeAccount: source.account,
          forgeRepository: "team/app",
          admin: false,
        }),
      );
      expect(useGitStore.getState().prData["__branchname:p1:feature"]?.state).toBe("open");
      expect(syncMergedPrBaseMock).not.toHaveBeenCalled();
      expect(onRefresh).toHaveBeenCalledOnce();
    },
  );

  describe.each(replacementSources)(
    "same-key $change replacement",
    ({ source: replacementSource }) => {
      function expectedOriginalTarget() {
        return {
          projectLocation: { kind: "posix", path: "/repo" },
          forgeAccount: { forge: "gitlab", host: "https://git.example", login: "alice" },
          forgeRepository: "team/app",
          prNumber: 7,
        };
      }

      it.each([
        ["merge", "forgeMergePrAtHead"],
        ["close", "forgeClosePr"],
        ["ready", "forgeMarkPrReady"],
        ["update", "forgeUpdatePrBranch"],
      ] as const)(
        "discards a held %s completion without retargeting it",
        async (action, method) => {
          const target = expectedOriginalTarget();
          const expectedRequests = {
            merge: { ...target, expectedHeadSha: "a".repeat(40), method: "squash", admin: false },
            close: target,
            ready: target,
            update: { ...target, rebase: false },
          };
          const held = Promise.withResolvers<void>();
          const priorPr = { ...openPr, source, headSha: "a".repeat(40) };
          const { replacementPr, replacementDetails, expectedPr, expectedDetails } =
            prepareReplacement(
              { ...priorPr, title: "Current B", source: replacementSource },
              { ...reviewDetails, title: "Current B", source: replacementSource },
            );
          useGitStore.setState({ prData: { "__branchname:p1:feature": priorPr } });
          bridgeMock[method].mockReturnValue(held.promise);
          const onRefresh = vi.fn<() => void>();
          const { result } = renderHook(() =>
            usePrWriteActions({
              projectLocation: { kind: "posix", path: "/repo" },
              projectId: "p1",
              prKey: "__branchname:p1:feature",
              onRefresh,
            }),
          );
          const actions = {
            merge: () => result.current.handleMergePr("squash"),
            close: () => result.current.handleClosePr(),
            ready: () => result.current.handleMarkPrReady(),
            update: () => result.current.handleUpdatePrBranch(),
          };
          let completion!: Promise<void>;
          act(() => {
            completion = actions[action]();
          });
          act(() => {
            useGitStore.getState().setPrData("__branchname:p1:feature", replacementPr);
            useGitStore.getState().setPrDetails("p1#7", replacementDetails);
          });
          await act(async () => {
            held.resolve();
            await completion;
          });
          expect(bridgeMock[method]).toHaveBeenCalledExactlyOnceWith(expectedRequests[action]);
          expect(useGitStore.getState().prData["__branchname:p1:feature"]).toBe(replacementPr);
          expect(useGitStore.getState().prData["__branchname:p1:feature"]).toEqual(expectedPr);
          expect(useGitStore.getState().prDetails["p1#7"]).toBe(replacementDetails);
          expect(useGitStore.getState().prDetails["p1#7"]).toEqual(expectedDetails);
          expect(bridgeMock.forgeMergePr).not.toHaveBeenCalled();
          expect(bridgeMock.ghMergePr).not.toHaveBeenCalled();
          expect(bridgeMock.ghMergePrAtHead).not.toHaveBeenCalled();
          expect(bridgeMock.forgeGetPrDetails).not.toHaveBeenCalled();
          expect(bridgeMock.gitPull).not.toHaveBeenCalled();
          expect(bridgeMock.gitPullRebase).not.toHaveBeenCalled();
          expect(syncMergedPrBaseMock).not.toHaveBeenCalled();
          expect(onRefresh).not.toHaveBeenCalled();
        },
      );

      it("discards a held merge readback after the current row changes", async () => {
        const target = expectedOriginalTarget();
        const held = Promise.withResolvers<{ pr: PrData; details: PrDetails }>();
        const priorPr = { ...openPr, source, headSha: "a".repeat(40) };
        const { replacementPr, replacementDetails, expectedPr, expectedDetails } =
          prepareReplacement(
            { ...priorPr, source: replacementSource },
            { ...reviewDetails, source: replacementSource },
          );
        useGitStore.setState({ prData: { "__branchname:p1:feature": priorPr } });
        bridgeMock.forgeMergePrAtHead.mockResolvedValue(undefined);
        bridgeMock.forgeGetPrDetails.mockReturnValue(held.promise);
        const onRefresh = vi.fn<() => void>();
        const { result } = renderHook(() =>
          usePrWriteActions({
            projectLocation: { kind: "posix", path: "/repo" },
            projectId: "p1",
            prKey: "__branchname:p1:feature",
            onRefresh,
          }),
        );
        let completion!: Promise<void>;
        await act(async () => {
          completion = result.current.handleMergePr("squash");
          await Promise.resolve();
        });
        expect(bridgeMock.forgeGetPrDetails).toHaveBeenCalledOnce();
        act(() => {
          useGitStore.getState().setPrData("__branchname:p1:feature", replacementPr);
          useGitStore.getState().setPrDetails("p1#7", replacementDetails);
        });
        await act(async () => {
          held.resolve({ pr: { ...priorPr, state: "merged" }, details: reviewDetails });
          await completion;
        });
        expect(useGitStore.getState().prData["__branchname:p1:feature"]).toBe(replacementPr);
        expect(useGitStore.getState().prData["__branchname:p1:feature"]).toEqual(expectedPr);
        expect(useGitStore.getState().prDetails["p1#7"]).toBe(replacementDetails);
        expect(useGitStore.getState().prDetails["p1#7"]).toEqual(expectedDetails);
        expect(bridgeMock.forgeMergePr).not.toHaveBeenCalled();
        expect(bridgeMock.ghMergePr).not.toHaveBeenCalled();
        expect(bridgeMock.ghMergePrAtHead).not.toHaveBeenCalled();
        expect(bridgeMock.gitPull).not.toHaveBeenCalled();
        expect(bridgeMock.gitPullRebase).not.toHaveBeenCalled();
        expect(syncMergedPrBaseMock).not.toHaveBeenCalled();
        expect(onRefresh).not.toHaveBeenCalled();
        expect(bridgeMock.forgeMergePrAtHead).toHaveBeenCalledExactlyOnceWith({
          ...target,
          expectedHeadSha: "a".repeat(40),
          method: "squash",
          admin: false,
        });
        expect(bridgeMock.forgeGetPrDetails).toHaveBeenCalledExactlyOnceWith(target);
      });
    },
  );

  describe("rejected stale writes", () => {
    const rejectionMessage = "base branch policy";
    const methods = {
      merge: "forgeMergePrAtHead",
      ready: "forgeMarkPrReady",
      update: "forgeUpdatePrBranch",
      edit: "forgeEditPr",
    } as const;

    async function rejectHeldWrite(
      action: keyof typeof methods,
      replacement?: "repository" | "number",
    ) {
      const key = "__branchname:p1:feature";
      const method = methods[action];
      const held = Promise.withResolvers<void>();
      const priorSource = { ...source, capabilities: { ...source.capabilities, adminMerge: true } };
      const prior = prepareReplacement(
        { ...openPr, headSha: "a".repeat(40), source: priorSource },
        { ...reviewDetails, source: priorSource },
      );
      const { replacementPr: priorPr, replacementDetails: priorDetails } = prior;
      const priorDetailsKey = `p1#${priorPr.number}`;
      const replacementSource =
        replacement === "repository" ? { ...priorSource, repository: "other/app" } : priorSource;
      const number = replacement === "number" ? 8 : priorPr.number;
      const active = replacement
        ? prepareReplacement(
            {
              ...priorPr,
              number,
              url: `https://github.com/owner/repo/pull/${number}`,
              source: replacementSource,
            },
            { ...priorDetails, number, source: replacementSource },
          )
        : prior;
      const { replacementPr, replacementDetails, expectedPr, expectedDetails } = active;
      const detailsKey = `p1#${replacementPr.number}`;
      useGitStore.setState({
        prData: { [key]: priorPr },
        prDetails: { [priorDetailsKey]: priorDetails },
      });
      bridgeMock.forgeGetPrDetails.mockResolvedValue({ pr: priorPr, details: priorDetails });
      bridgeMock[method].mockReturnValue(held.promise);
      const onRefresh = vi.fn<() => void>();
      const { result } = renderHook(() =>
        usePrWriteActions({
          projectLocation: { kind: "posix", path: "/repo" },
          projectId: "p1",
          prKey: key,
          onRefresh,
        }),
      );
      const actions = {
        merge: () => result.current.handleMergePr("squash"),
        ready: () => result.current.handleMarkPrReady(),
        update: () => result.current.handleUpdatePrBranch(),
        edit: () => result.current.handleEditPr({ title: "Renamed" }),
      };
      let completion!: Promise<void | boolean>;
      await act(async () => {
        completion = actions[action]();
      });
      expect(bridgeMock[method]).toHaveBeenCalledOnce();
      if (replacement) {
        act(() => {
          useGitStore.getState().setPrData(key, replacementPr);
          useGitStore.getState().setPrDetails(detailsKey, replacementDetails);
        });
      }

      await act(async () => {
        held.reject(new Error(rejectionMessage));
        expect(await completion).toBe(action === "edit" ? false : undefined);
      });

      expect(bridgeMock[method]).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          forgeAccount: source.account,
          forgeRepository: source.repository,
          prNumber: priorPr.number,
        }),
      );
      expect(useGitStore.getState().prData[key]).toBe(replacementPr);
      expect(useGitStore.getState().prData[key]).toEqual(expectedPr);
      expect(useGitStore.getState().prDetails[detailsKey]).toBe(replacementDetails);
      expect(useGitStore.getState().prDetails).toEqual({
        [priorDetailsKey]: prior.expectedDetails,
        [detailsKey]: expectedDetails,
      });
      expect(bridgeMock.forgeGetPrDetails).toHaveBeenCalledTimes(action === "edit" ? 1 : 0);
      expect(bridgeMock.gitPull).not.toHaveBeenCalled();
      expect(bridgeMock.gitPullRebase).not.toHaveBeenCalled();
      expect(syncMergedPrBaseMock).not.toHaveBeenCalled();
      expect(onRefresh).not.toHaveBeenCalled();
      expect(result.current.pendingAction).toBeNull();
    }

    it.each(["merge", "ready", "update", "edit"] as const)(
      "suppresses an error from a held %s after replacement",
      async (action) => {
        await rejectHeldWrite(action, "repository");
        expect(toastDangerMock).not.toHaveBeenCalled();
      },
    );

    it("reports a held edit rejection for the same PR", async () => {
      await rejectHeldWrite("edit");
      expect(toastDangerMock).toHaveBeenCalledExactlyOnceWith(rejectionMessage);
    });

    it("suppresses a held PR 7 edit rejection after same-source PR 8 replaces it", async () => {
      await rejectHeldWrite("edit", "number");
      expect(toastDangerMock).not.toHaveBeenCalled();
    });
  });

  it("does not let a captured admin retry operate on a replacement row", async () => {
    const priorPr = {
      ...openPr,
      headSha: "a".repeat(40),
      source: { ...source, capabilities: { ...source.capabilities, adminMerge: true } },
    };
    useGitStore.setState({ prData: { "__branchname:p1:feature": priorPr } });
    bridgeMock.forgeMergePrAtHead.mockRejectedValue(new Error("base branch policy"));
    const { result } = renderHook(() =>
      usePrWriteActions({
        projectLocation: { kind: "posix", path: "/repo" },
        prKey: "__branchname:p1:feature",
        onRefresh: () => {},
      }),
    );
    await act(() => result.current.handleMergePr("squash"));
    const retry = toastDangerMock.mock.calls[0]?.[1]?.actionProps.onPress;
    expect(retry).toBeTypeOf("function");
    useGitStore.getState().setPrData("__branchname:p1:feature", {
      ...priorPr,
      source: replacementSources[0]!.source,
    });
    await act(async () => retry?.());
    expect(bridgeMock.forgeMergePrAtHead).toHaveBeenCalledOnce();
  });

  it("reports a local sync failure without offering to repeat an accepted merge", async () => {
    const priorPr = {
      ...openPr,
      headSha: "a".repeat(40),
      source: { ...source, capabilities: { ...source.capabilities, adminMerge: true } },
    };
    const mergedPr: PrData = { ...priorPr, state: "merged" };
    useGitStore.setState({ prData: { "__branchname:p1:feature": priorPr } });
    bridgeMock.forgeMergePrAtHead.mockResolvedValue(undefined);
    bridgeMock.forgeGetPrDetails.mockResolvedValue({ pr: mergedPr, details: reviewDetails });
    syncMergedPrBaseMock.mockRejectedValue(
      new Error("base branch policy: local checkout unavailable"),
    );
    const { result } = renderHook(() =>
      usePrWriteActions({
        projectLocation: { kind: "posix", path: "/repo" },
        projectId: "p1",
        prKey: "__branchname:p1:feature",
        onRefresh: () => {},
      }),
    );
    await act(() => result.current.handleMergePr("squash"));
    expect(useGitStore.getState().prData["__branchname:p1:feature"]).toBe(mergedPr);
    expect(toastDangerMock).toHaveBeenCalledExactlyOnceWith(
      "base branch policy: local checkout unavailable",
    );
    expect(bridgeMock.forgeMergePrAtHead).toHaveBeenCalledOnce();
  });

  it("loudly refuses an unsupported supplied head without an unconditional merge", async () => {
    const scopedPr = { ...openPr, source: bitbucketSource, headSha: "a".repeat(40) };
    useGitStore.setState({ prData: { "__branchname:p1:feature": scopedPr } });
    const refusal = msg("forge.unsupported", { forge: "bitbucket" });
    bridgeMock.forgeMergePrAtHead.mockRejectedValue(new Error(refusal));
    const onRefresh = vi.fn<() => void>();
    const { result } = renderHook(() =>
      usePrWriteActions({
        projectLocation: { kind: "posix", path: "/repo" },
        projectId: "p1",
        prKey: "__branchname:p1:feature",
        onRefresh,
      }),
    );
    await act(() => result.current.handleMergePr("squash"));
    expect(bridgeMock.forgeMergePrAtHead).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        expectedHeadSha: scopedPr.headSha,
        forgeAccount: bitbucketSource.account,
        forgeRepository: bitbucketSource.repository,
      }),
    );
    expect(bridgeMock.forgeMergePr).not.toHaveBeenCalled();
    expect(bridgeMock.ghMergePr).not.toHaveBeenCalled();
    expect(bridgeMock.forgeGetPrDetails).not.toHaveBeenCalled();
    expect(useGitStore.getState().prData["__branchname:p1:feature"]).toBe(scopedPr);
    expect(syncMergedPrBaseMock).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(toastDangerMock).toHaveBeenCalledExactlyOnceWith(refusal);
  });

  it("does not send an edit when the source host cannot edit the review", async () => {
    useGitStore.setState({
      prData: {
        "__branchname:p1:feature": {
          ...openPr,
          source: { ...source, capabilities: { ...source.capabilities, edit: false } },
        },
      },
    });
    const { result } = renderHook(() =>
      usePrWriteActions({
        projectLocation: { kind: "posix", path: "/repo" },
        prKey: "__branchname:p1:feature",
        onRefresh: () => {},
      }),
    );
    await act(async () => {
      expect(await result.current.handleEditPr({ title: "Renamed", body: "Notes" })).toBe(false);
    });
    expect(bridgeMock.forgeEditPr).not.toHaveBeenCalled();
  });

  describe("editing against the live review", () => {
    const key = "__branchname:p1:feature";
    const staleDetails = { ...reviewDetails, title: "Old title", body: "Loaded body" };

    function setup(liveBody: string) {
      const prior = { ...openPr, source };
      useGitStore.setState({
        prData: { [key]: prior },
        prDetails: { "p1#7": staleDetails },
      });
      bridgeMock.forgeGetPrDetails.mockResolvedValue({
        pr: prior,
        details: { ...reviewDetails, title: "Live title", body: liveBody },
      });
      bridgeMock.forgeEditPr.mockResolvedValue(undefined);
      const onRefresh = vi.fn<() => void>();
      const { result } = renderHook(() =>
        usePrWriteActions({
          projectLocation: { kind: "posix", path: "/repo" },
          projectId: "p1",
          prKey: key,
          onRefresh,
        }),
      );
      return { result, onRefresh };
    }

    it("sends the live description for a title-only edit, not the loaded copy", async () => {
      const { result, onRefresh } = setup("Newer host description");

      await act(async () => {
        expect(await result.current.handleEditPr({ title: " Renamed " })).toBe(true);
      });

      expect(bridgeMock.forgeEditPr).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title: "Renamed", body: "Newer host description" }),
      );
      expect(useGitStore.getState().prDetails["p1#7"]).toMatchObject({
        title: "Renamed",
        body: "Newer host description",
      });
      expect(onRefresh).toHaveBeenCalledOnce();
    });

    it("sends the live title for a description-only edit", async () => {
      const { result } = setup("Loaded body");

      await act(async () => {
        expect(
          await result.current.handleEditPr({ body: "Rewritten", expectedBody: "Loaded body" }),
        ).toBe(true);
      });

      expect(bridgeMock.forgeEditPr).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title: "Live title", body: "Rewritten" }),
      );
      expect(useGitStore.getState().prDetails["p1#7"]?.body).toBe("Rewritten");
    });

    it("refuses a description edit started from a stale copy without writing", async () => {
      const { result, onRefresh } = setup("Newer host description");

      await act(async () => {
        expect(
          await result.current.handleEditPr({ body: "Rewritten", expectedBody: "Loaded body" }),
        ).toBe(false);
      });

      expect(bridgeMock.forgeEditPr).not.toHaveBeenCalled();
      expect(toastDangerMock).toHaveBeenCalledExactlyOnceWith(
        "The description changed since you started editing. Reload and reapply your edit.",
      );
      expect(useGitStore.getState().prDetails["p1#7"]?.body).toBe("Loaded body");
      expect(onRefresh).not.toHaveBeenCalled();
    });

    it("writes nothing when neither field is edited or the title is blank", async () => {
      const { result } = setup("Loaded body");

      await act(async () => {
        expect(await result.current.handleEditPr({})).toBe(false);
        expect(await result.current.handleEditPr({ title: "   " })).toBe(false);
      });

      expect(bridgeMock.forgeGetPrDetails).not.toHaveBeenCalled();
      expect(bridgeMock.forgeEditPr).not.toHaveBeenCalled();
    });
  });

  it("saves a scoped edit and drops it when the source is replaced first", async () => {
    const prior = { ...openPr, source };
    useGitStore.setState({
      prData: { "__branchname:p1:feature": prior },
      prDetails: { "p1#7": reviewDetails },
    });
    bridgeMock.forgeGetPrDetails.mockResolvedValue({ pr: prior, details: reviewDetails });
    let release: (() => void) | undefined;
    bridgeMock.forgeEditPr.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const onRefresh = vi.fn<() => void>();
    const { result } = renderHook(() =>
      usePrWriteActions({
        projectLocation: { kind: "posix", path: "/repo" },
        projectId: "p1",
        prKey: "__branchname:p1:feature",
        onRefresh,
      }),
    );
    const pending = result.current.handleEditPr({ title: " Renamed ", body: "Notes" });
    await waitFor(() => expect(bridgeMock.forgeEditPr).toHaveBeenCalledTimes(1));
    expect(bridgeMock.forgeEditPr).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        prNumber: 7,
        title: "Renamed",
        body: "Notes",
        forgeAccount: source.account,
        forgeRepository: source.repository,
      }),
    );
    useGitStore.getState().setPrData("__branchname:p1:feature", {
      ...prior,
      source: { ...source, repository: "other/app" },
    });
    await act(async () => {
      release?.();
      expect(await pending).toBe(false);
    });
    expect(useGitStore.getState().prData["__branchname:p1:feature"]?.title).toBe(prior.title);
    expect(useGitStore.getState().prDetails["p1#7"]?.body).toBe("");
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("keeps the replacement review busy when the old close fails", async () => {
    const prior = { ...openPr, source };
    const key = "__branchname:p1:feature";
    useGitStore.setState({ prData: { [key]: prior } });
    let rejectClose: (error: Error) => void = () => {};
    bridgeMock.forgeClosePr.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectClose = reject;
        }),
    );
    bridgeMock.forgeGetPrDetails.mockResolvedValue({ pr: prior, details: reviewDetails });
    let releaseEdit: (() => void) | undefined;
    bridgeMock.forgeEditPr.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseEdit = resolve;
        }),
    );
    const { result } = renderHook(() =>
      usePrWriteActions({
        projectLocation: { kind: "posix", path: "/repo" },
        projectId: "p1",
        prKey: key,
        onRefresh: () => {},
      }),
    );
    const closing = result.current.handleClosePr();
    await act(async () => {
      await Promise.resolve();
    });
    useGitStore.getState().setPrData(key, {
      ...prior,
      source: { ...source, repository: "other/app" },
    });
    const editing = result.current.handleEditPr({ title: "Current", body: "Notes" });
    await waitFor(() => expect(bridgeMock.forgeEditPr).toHaveBeenCalledTimes(1));
    expect(result.current.pendingAction).toBe("edit");
    await act(async () => {
      rejectClose(new Error("old close failed"));
      await closing;
    });
    expect(result.current.pendingAction).toBe("edit");
    expect(toastDangerMock).not.toHaveBeenCalled();
    await act(async () => {
      releaseEdit?.();
      expect(await editing).toBe(true);
    });
    expect(result.current.pendingAction).toBeNull();
  });

  describe.each([true, false])("conditional merge dispatch (scoped=%s)", (scoped) => {
    it.each(["a".repeat(40), "", "not-a-head"])(
      "never drops supplied condition %j",
      async (expectedHeadSha) => {
        const conditional = scoped ? bridgeMock.forgeMergePrAtHead : bridgeMock.ghMergePrAtHead;
        conditional.mockImplementation(async (input) => {
          ghMergePrAtHeadPayloadSchema.parse(input);
        });
        const payload = {
          projectLocation: { kind: "posix" as const, path: "/repo" },
          prNumber: 7,
          method: "squash" as const,
          admin: false,
        };
        const results = await Promise.allSettled([
          reviewClient(scoped ? bitbucketSource : undefined).merge(payload, expectedHeadSha),
        ]);
        expect(results[0]?.status).toBe(expectedHeadSha.length === 40 ? "fulfilled" : "rejected");
        expect(conditional).toHaveBeenCalledExactlyOnceWith({
          ...payload,
          ...(scoped
            ? { forgeAccount: bitbucketSource.account, forgeRepository: bitbucketSource.repository }
            : {}),
          expectedHeadSha,
        });
        expect(bridgeMock.forgeMergePr).not.toHaveBeenCalled();
        expect(bridgeMock.ghMergePr).not.toHaveBeenCalled();
      },
    );

    it("preserves the explicitly unconditional no-head route", async () => {
      const payload = {
        projectLocation: { kind: "posix" as const, path: "/repo" },
        prNumber: 7,
        method: "squash" as const,
        admin: false,
      };
      await reviewClient(scoped ? bitbucketSource : undefined).merge(payload);
      expect(scoped ? bridgeMock.forgeMergePr : bridgeMock.ghMergePr).toHaveBeenCalledOnce();
      expect(bridgeMock.forgeMergePrAtHead).not.toHaveBeenCalled();
      expect(bridgeMock.ghMergePrAtHead).not.toHaveBeenCalled();
    });
  });

  describe("optimistic state changes", () => {
    const key = "__branchname:p1:feature";
    const draftSource = {
      ...source,
      capabilities: { ...source.capabilities, convertToDraft: true },
    };
    const actions = {
      close: {
        method: "forgeClosePr",
        start: { ...openPr, source } as PrData,
        expected: { state: "closed" },
        run: (hook: ReturnType<typeof usePrWriteActions>) => hook.handleClosePr(),
      },
      reopen: {
        method: "forgeReopenPr",
        start: { ...openPr, state: "closed", source } as PrData,
        expected: { state: "open" },
        run: (hook: ReturnType<typeof usePrWriteActions>) => hook.handleReopenPr(),
      },
      draft: {
        method: "forgeConvertPrToDraft",
        start: { ...openPr, source: draftSource } as PrData,
        expected: { state: "draft", isDraft: true },
        run: (hook: ReturnType<typeof usePrWriteActions>) => hook.handleConvertPrToDraft(),
      },
    } as const;

    function mount(start: PrData) {
      useGitStore.setState({ prData: { [key]: start } });
      return renderHook(() =>
        usePrWriteActions({
          projectLocation: { kind: "posix", path: "/repo" },
          projectId: "p1",
          prKey: key,
          onRefresh: () => {},
        }),
      );
    }

    it.each(Object.keys(actions) as (keyof typeof actions)[])(
      "shows %s in the store before the host answers and keeps it on success",
      async (name) => {
        const { method, start, expected, run } = actions[name];
        const held = Promise.withResolvers<void>();
        bridgeMock[method].mockReturnValue(held.promise);
        const { result } = mount(start);
        let completion!: Promise<void>;
        act(() => {
          completion = run(result.current);
        });
        expect(useGitStore.getState().prData[key]).toMatchObject(expected);
        await act(async () => {
          held.resolve();
          await completion;
        });
        expect(useGitStore.getState().prData[key]).toMatchObject(expected);
        expect(toastDangerMock).not.toHaveBeenCalled();
      },
    );

    it.each(Object.keys(actions) as (keyof typeof actions)[])(
      "restores the previous review and reports the error when %s fails",
      async (name) => {
        const { method, start, run } = actions[name];
        const held = Promise.withResolvers<void>();
        bridgeMock[method].mockReturnValue(held.promise);
        const { result } = mount(start);
        let completion!: Promise<void>;
        act(() => {
          completion = run(result.current);
        });
        expect(useGitStore.getState().prData[key]).not.toBe(start);
        await act(async () => {
          held.reject(new Error("host refused"));
          await completion;
        });
        expect(useGitStore.getState().prData[key]).toBe(start);
        expect(toastDangerMock).toHaveBeenCalledExactlyOnceWith("host refused");
        expect(result.current.pendingAction).toBeNull();
      },
    );

    it("does not roll back over a newer poll of the same review but still surfaces the error", async () => {
      const held = Promise.withResolvers<void>();
      bridgeMock.forgeClosePr.mockReturnValue(held.promise);
      const start = { ...openPr, source } as PrData;
      const { result } = mount(start);
      let completion!: Promise<void>;
      act(() => {
        completion = result.current.handleClosePr();
      });
      const newer: PrData = { ...start, title: "Refetched", state: "open" };
      act(() => useGitStore.getState().setPrData(key, newer));
      await act(async () => {
        held.reject(new Error("host refused"));
        await completion;
      });
      expect(useGitStore.getState().prData[key]).toBe(newer);
      expect(toastDangerMock).toHaveBeenCalledExactlyOnceWith("host refused");
    });

    it("suppresses the error toast when a different review replaced the optimistic one", async () => {
      const held = Promise.withResolvers<void>();
      bridgeMock.forgeClosePr.mockReturnValue(held.promise);
      const start = { ...openPr, source } as PrData;
      const { result } = mount(start);
      let completion!: Promise<void>;
      act(() => {
        completion = result.current.handleClosePr();
      });
      const differentPr: PrData = { ...start, number: 999, title: "Other PR", state: "open" };
      act(() => useGitStore.getState().setPrData(key, differentPr));
      await act(async () => {
        held.reject(new Error("host refused"));
        await completion;
      });
      expect(useGitStore.getState().prData[key]).toBe(differentPr);
      expect(toastDangerMock).not.toHaveBeenCalled();
    });

    it("re-applies closed state if a background poll overwrote it before close succeeded", async () => {
      const held = Promise.withResolvers<void>();
      bridgeMock.forgeClosePr.mockReturnValue(held.promise);
      const start = { ...openPr, source } as PrData;
      const { result } = mount(start);
      let completion!: Promise<void>;
      act(() => {
        completion = result.current.handleClosePr();
      });
      const polled: PrData = { ...start, title: "Refetched", state: "open" };
      act(() => useGitStore.getState().setPrData(key, polled));
      await act(async () => {
        held.resolve();
        await completion;
      });
      expect(useGitStore.getState().prData[key]?.state).toBe("closed");
      expect(useGitStore.getState().prData[key]?.title).toBe("Refetched");
    });
  });

  describe("merge queue and stacked PR actions", () => {
    const key = "__branchname:p1:feature";
    const queueSource: ForgeRepository = {
      ...source,
      capabilities: { ...source.capabilities, mergeQueue: true, stacks: true, stackActions: true },
    };
    const sampleStack = {
      kind: "derived" as const,
      base: "main",
      layers: [
        {
          number: 7,
          title: "Base",
          state: "open" as const,
          isDraft: false,
          headBranch: "feature",
          baseBranch: "main",
        },
        {
          number: 8,
          title: "Top",
          state: "open" as const,
          isDraft: false,
          headBranch: "feature-2",
          baseBranch: "feature",
        },
      ],
    };

    it("enqueues and dequeues a PR and keeps state unchanged on failure", async () => {
      const start: PrData = { ...openPr, headSha: "a".repeat(40), source: queueSource };
      useGitStore.setState({ prData: { [key]: start }, prStacks: {} });
      bridgeMock.forgeEnqueuePr.mockResolvedValueOnce(undefined);
      bridgeMock.forgeDequeuePr.mockResolvedValueOnce(undefined);
      const onRefresh = vi.fn<() => void>();
      const { result } = renderHook(() =>
        usePrWriteActions({
          projectLocation: { kind: "posix", path: "/repo" },
          projectId: "p1",
          prKey: key,
          onRefresh,
        }),
      );

      await act(() => result.current.handleEnqueuePr());
      expect(bridgeMock.forgeEnqueuePr).toHaveBeenCalledWith(
        expect.objectContaining({ prNumber: 7, expectedHeadSha: "a".repeat(40) }),
      );
      expect(useGitStore.getState().prData[key]).toMatchObject({
        isMergeQueueEnabled: true,
        isInMergeQueue: true,
      });

      await act(() => result.current.handleDequeuePr());
      expect(bridgeMock.forgeDequeuePr).toHaveBeenCalledWith(
        expect.objectContaining({ prNumber: 7 }),
      );
      expect(useGitStore.getState().prData[key]?.isInMergeQueue).toBe(false);
      expect(useGitStore.getState().prData[key]?.mergeQueue).toBeUndefined();

      bridgeMock.forgeEnqueuePr.mockRejectedValueOnce(new Error("queue refused"));
      await act(() => result.current.handleEnqueuePr());
      expect(useGitStore.getState().prData[key]?.isInMergeQueue).toBe(false);
      expect(toastDangerMock).toHaveBeenCalledWith("queue refused");
    });

    it("links, restacks, and merges stacks while updating prStacks cache", async () => {
      const start: PrData = { ...openPr, headSha: "a".repeat(40), source: queueSource };
      useGitStore.setState({ prData: { [key]: start }, prStacks: {} });
      bridgeMock.forgeLinkPrStack.mockResolvedValueOnce({ stack: sampleStack });
      bridgeMock.forgeRestackPr.mockResolvedValueOnce({ stack: sampleStack, updatedCount: 2 });
      bridgeMock.gitFetch.mockResolvedValue(undefined);
      bridgeMock.getGitStatus.mockResolvedValue({ tracking: "origin/feature", behind: 0 });
      bridgeMock.forgeMergePrStack
        .mockResolvedValueOnce({ status: "queued", completedNumbers: [], queuedNumber: 7 })
        .mockResolvedValueOnce({ status: "merged", completedNumbers: [7, 8] })
        .mockResolvedValueOnce({ status: "partial", completedNumbers: [7] });

      const onRefresh = vi.fn<() => void>();
      const { result } = renderHook(() =>
        usePrWriteActions({
          projectLocation: { kind: "posix", path: "/repo" },
          projectId: "p1",
          prKey: key,
          onRefresh,
        }),
      );

      await act(() => result.current.handleLinkPrStack());
      expect(useGitStore.getState().prStacks["p1#7"]).toEqual(sampleStack);
      expect(toastSuccessMock).toHaveBeenCalledWith("Linked pull request stack.");

      const pins = [{ number: 7, headBranch: "feature", headSha: "a".repeat(40) }];
      await act(() => result.current.handleRestackPr(pins));
      expect(bridgeMock.forgeRestackPr).toHaveBeenCalledWith(
        expect.objectContaining({ prNumber: 7, expectedLayers: pins }),
      );
      expect(toastSuccessMock).toHaveBeenCalledWith("Restacked 2 layer(s).");

      await act(() => result.current.handleMergePrStack(pins, "squash"));
      expect(toastInfoMock).toHaveBeenCalledWith("Stack merge paused: #7 is in the merge queue.");
      await act(() => result.current.handleMergePrStack(pins, "squash"));
      expect(toastSuccessMock).toHaveBeenCalledWith("Merged 2 pull request(s).");
      await act(() => result.current.handleMergePrStack(pins, "squash"));
      expect(toastInfoMock).toHaveBeenCalledWith("Merged 1 layer(s). Refresh to check status.");
      expect(onRefresh).toHaveBeenCalledTimes(5);
    });

    describe("local checkout after a restack", () => {
      const pins = [{ number: 7, headBranch: "feature", headSha: "a".repeat(40) }];
      const start: PrData = { ...openPr, headSha: "a".repeat(40), source: queueSource };
      const checkout = { kind: "posix" as const, path: "/repo-worktree" };

      async function restack(skipLocalSync = false) {
        const onRefresh = vi.fn<() => void>();
        const { result } = renderHook(() =>
          usePrWriteActions({
            projectLocation: { kind: "posix", path: "/repo" },
            localSyncLocation: checkout,
            skipLocalSync,
            projectId: "p1",
            prKey: key,
            onRefresh,
          }),
        );
        await act(() => result.current.handleRestackPr(pins));
        return onRefresh;
      }

      beforeEach(() => {
        useGitStore.setState({ prData: { [key]: start }, prStacks: {} });
        bridgeMock.forgeRestackPr.mockResolvedValue({ stack: sampleStack, updatedCount: 1 });
        bridgeMock.gitFetch.mockResolvedValue(undefined);
        bridgeMock.getGitStatus.mockResolvedValue({ tracking: "origin/feature", behind: 2 });
        bridgeMock.gitPullRebase.mockResolvedValue(undefined);
      });

      it("follows the rewritten remote branch", async () => {
        const onRefresh = await restack();
        expect(bridgeMock.getGitStatus).toHaveBeenCalledWith(
          expect.objectContaining({ projectLocation: checkout }),
        );
        expect(bridgeMock.gitPullRebase).toHaveBeenCalledExactlyOnceWith({
          projectLocation: checkout,
          remote: "origin",
        });
        expect(onRefresh).toHaveBeenCalledOnce();
      });

      it("still follows it when a poll reports the new head first", async () => {
        bridgeMock.forgeRestackPr.mockImplementation(async () => {
          useGitStore.setState({ prData: { [key]: { ...start, headSha: "b".repeat(40) } } });
          return { stack: sampleStack, updatedCount: 1 };
        });
        const onRefresh = await restack();
        expect(toastSuccessMock).toHaveBeenCalledWith("Restacked 1 layer(s).");
        expect(bridgeMock.gitPullRebase).toHaveBeenCalledOnce();
        expect(onRefresh).toHaveBeenCalledOnce();
      });

      it("follows the layers a failed restack had already rewritten", async () => {
        bridgeMock.forgeRestackPr.mockRejectedValue(new Error("Conflict while restacking PR #8"));
        const onRefresh = await restack();
        expect(toastDangerMock).toHaveBeenCalledExactlyOnceWith("Conflict while restacking PR #8");
        expect(bridgeMock.gitPullRebase).toHaveBeenCalledOnce();
        expect(onRefresh).toHaveBeenCalledOnce();
      });

      it.each([
        ["another branch is checked out", { tracking: "origin/other", behind: 2 }],
        ["the branch did not move", { tracking: "origin/feature", behind: 0 }],
      ])("leaves the checkout alone when %s", async (_case, status) => {
        bridgeMock.getGitStatus.mockResolvedValue(status);
        const onRefresh = await restack();
        expect(bridgeMock.gitPullRebase).not.toHaveBeenCalled();
        expect(onRefresh).toHaveBeenCalledOnce();
      });

      it("does not touch any checkout for a review opened without one", async () => {
        await restack(true);
        expect(bridgeMock.gitFetch).not.toHaveBeenCalled();
        expect(bridgeMock.gitPullRebase).not.toHaveBeenCalled();
      });

      it("reports a failed pull and still refreshes", async () => {
        bridgeMock.gitPullRebase.mockRejectedValue(new Error("rebase stopped"));
        const onRefresh = await restack();
        expect(toastDangerMock).toHaveBeenCalledExactlyOnceWith("rebase stopped");
        expect(onRefresh).toHaveBeenCalledOnce();
      });
    });
  });
});
