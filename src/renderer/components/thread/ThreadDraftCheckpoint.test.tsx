import {
  TurnClientContextSource,
  type TurnClientContextCapture,
} from "@/renderer/components/composer/turnClientContext";
import * as draftSubmission from "@/renderer/actions/clientDraftSubmission";
import "@/renderer/testUtils/clientDraftDatabase";
import "@/renderer/components/providers/bootstrap";
import type { ReactNode, ComponentProps } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { composerDraftStorage } from "@/renderer/state/composerDraftStorage";
import { listClientSubmissions } from "@/renderer/state/composerDrafts/clientDraftDatabase";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import type { AgentStatus, Project } from "@/shared/contracts";
import { registerComposerRuntimeRequirement } from "../providers/composerRuntimeRequirement";
import { ThreadDraftComposerArea } from "./ThreadDraftComposerArea";

vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => false,
  isQuickComposerWindow: () => false,
  readBridge: () => ({
    scanSkills: async () => ({ skills: [], effectiveSkillIds: [], issues: [] }),
  }),
}));
vi.mock("./ThreadComposer", () => ({
  ThreadComposer: (props: {
    inputContent: ReactNode;
    attachmentBar: ReactNode;
    fixedContent: ReactNode;
    onSubmit(): void;
    submitDisabled: boolean;
  }) => (
    <div>
      {props.attachmentBar}
      {props.fixedContent}
      {props.inputContent}
      <button type="button" disabled={props.submitDisabled} onClick={props.onSubmit}>
        Send fixture
      </button>
    </div>
  ),
}));
const project: Project = {
  id: "checkpoint",
  name: "Project",
  location: { kind: "posix", path: "/project" },
  createdAt: "2026-11-01",
};
const agent: AgentStatus = {
  kind: "codex",
  label: "Agent",
  installed: true,
  authState: "authenticated",
  capabilities: {
    models: [{ id: "test", label: "Test" }],
    efforts: [],
    modelEfforts: {},
    modes: ["agent"],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "server",
    presentationMode: "gui",
    presentationModes: ["gui"],
    settingDefs: [],
  },
};
const draft = {
  segments: [{ kind: "text" as const, content: "Preserve this prompt" }],
  attachments: [
    { id: "file", name: "notes.txt", path: "/notes.txt", isImage: false, mimeType: "text/plain" },
  ],
};
function form(
  onStart: ComponentProps<typeof ThreadDraftComposerArea>["onStart"] = vi.fn<() => Promise<void>>(),
  capture?: TurnClientContextCapture,
  selectedAgent: AgentStatus = agent,
) {
  return render(
    <TurnClientContextSource value={capture}>
      <ThreadDraftComposerArea
        project={project}
        selectedAgent={selectedAgent}
        config={{ model: "test" }}
        controls={[]}
        compact={false}
        paneCount={1}
        gitBranch={undefined}
        worktreeMode={false}
        supportsModePicker={false}
        presentationMode="gui"
        onConfigChange={() => {}}
        onWorktreeModeChange={() => {}}
        onSwitchBranch={() => {}}
        onRememberPresentationMode={() => {}}
        onStart={onStart}
      />
    </TurnClientContextSource>,
  );
}
beforeEach(async () => {
  useAppStore.setState({
    projects: [project],
    draftContents: {},
    draftContentDiscardRequests: {},
    pendingComposerSeeds: {},
    pendingDraftWorktreeSelections: {},
  });
  useAppStore.getState().saveDraftContent(project.id, draft);
  await composerDraftStorage()!.flushRequired();
});

it("preserves a new GUI draft while its provider runtime needs installation", async () => {
  const onStart = vi.fn<() => Promise<void>>();
  // No built-in provider registers a composer runtime requirement anymore
  // (Antigravity's retired with the registry artifact), so a fixture provider
  // carries one to cover the shared install-dock blocking path.
  const kind = "fixture-install-required";
  registerComposerRuntimeRequirement(kind, (status, presentation) =>
    presentation === "gui" && status.runtimeVariants?.acp?.installed !== true
      ? {
          description: msg`For GUI chats, install the fixture runtime.`,
          installLabel: msg`Install runtime`,
          registryAgentId: "fixture-runtime",
        }
      : undefined,
  );
  const view = form(onStart, undefined, { ...agent, kind, authState: "missing" });
  await waitFor(() =>
    expect(screen.getByRole("textbox")).toHaveTextContent("Preserve this prompt"),
  );
  expect(screen.getByText("For GUI chats, install the fixture runtime.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Install runtime" })).toBeEnabled();
  expect(screen.queryByText("Sign in required")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Send fixture" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Send fixture" }));
  expect(onStart).not.toHaveBeenCalled();
  expect(screen.getByText("notes.txt")).toBeInTheDocument();
  expect(useAppStore.getState().draftContents[project.id]).toEqual(draft);
  view.unmount();
});

it("restores text and attachments without inventing a new draft revision", async () => {
  const before = composerDraftStorage()!.currentIdentity("project", project.id);
  const first = form();
  await waitFor(() =>
    expect(screen.getByRole("textbox")).toHaveTextContent("Preserve this prompt"),
  );
  expect(composerDraftStorage()!.currentIdentity("project", project.id)).toEqual(before);
  first.unmount();
  const second = form();
  expect(screen.getByRole("textbox")).toHaveTextContent("Preserve this prompt");
  expect(composerDraftStorage()!.currentIdentity("project", project.id)).toEqual(before);
  second.unmount();
});

it.each(["accepted", "rejected"] as const)(
  "defers a draft reopened before launch preparation finishes (%s)",
  async (outcome) => {
    const report = vi.spyOn(toast, "danger").mockReturnValue("test-toast");
    const capture = Promise.withResolvers<Awaited<ReturnType<TurnClientContextCapture>>>();
    const onStart = vi.fn<() => Promise<"accepted">>(async () => {
      if (outcome === "rejected") {
        throw new RemoteClientError("Invalid params", 422, "thread_launch_failed");
      }
      return "accepted";
    });
    try {
      const first = form(onStart, () => capture.promise);
      fireEvent.click(screen.getByRole("button", { name: "Send fixture" }));
      expect(onStart).not.toHaveBeenCalled();
      first.unmount();

      const reopened = form(onStart);
      const editor = screen.getByRole("textbox");
      expect(editor).toHaveTextContent(/^$/);
      expect(screen.queryByText("notes.txt")).toBeNull();

      await act(async () => capture.resolve(undefined));
      await waitFor(() => expect(onStart).toHaveBeenCalledOnce());
      await waitFor(async () => expect(await listClientSubmissions()).toEqual([]));
      expect(editor).toHaveTextContent(outcome === "accepted" ? /^$/ : "Preserve this prompt");
      expect(screen.queryAllByText("notes.txt")).toHaveLength(outcome === "accepted" ? 0 : 1);
      expect(screen.queryByRole("button", { name: "Restore a copy" })).toBeNull();
      expect(report.mock.calls).toEqual(outcome === "accepted" ? [] : [["Invalid params"]]);
      reopened.unmount();
      expect(useAppStore.getState().draftContents[project.id]).toEqual(
        outcome === "accepted" ? undefined : draft,
      );
    } finally {
      capture.resolve(undefined);
      report.mockRestore();
    }
  },
);

it.each([false, true])(
  "leaves a reopened draft free of the submitted prompt during launch (new edit: %s)",
  async (edit) => {
    const launch = Promise.withResolvers<"accepted">();
    const onStart = vi.fn<() => Promise<"accepted">>(() => launch.promise);
    const first = form(onStart);
    expect(screen.getByText("notes.txt")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Send fixture" }));
    await waitFor(() => expect(onStart).toHaveBeenCalledOnce());
    first.unmount();
    const reopened = form(onStart);
    await act(async () => {
      expect(await listClientSubmissions()).toEqual([
        expect.objectContaining({ state: "dispatching" }),
      ]);
    });
    const editor = screen.getByRole("textbox");
    expect(editor).not.toHaveTextContent("Preserve this prompt");
    expect(screen.queryByText("notes.txt")).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore a copy" })).toBeNull();
    if (edit) {
      editor.textContent = "Next draft";
      fireEvent.input(editor);
    }

    await act(async () => launch.resolve("accepted"));
    await waitFor(async () => expect(await listClientSubmissions()).toEqual([]));
    expect(editor).toHaveTextContent(edit ? "Next draft" : /^$/);
    expect(screen.queryByRole("button", { name: "Restore a copy" })).toBeNull();
    reopened.unmount();
    expect(useAppStore.getState().draftContents[project.id]).toEqual(
      edit ? { segments: [{ kind: "text", content: "Next draft" }], attachments: [] } : undefined,
    );
  },
);

it.each(["cancelled", "uncertain"] as const)(
  "restores the deferred draft when the launch ends as %s",
  async (outcome) => {
    const report = vi.spyOn(toast, "danger").mockReturnValue("test-toast");
    try {
      const launch = Promise.withResolvers<"cancelled">();
      const onStart = vi.fn<ComponentProps<typeof ThreadDraftComposerArea>["onStart"]>(
        async ({ clientSubmissionId }) => {
          const result = await launch.promise;
          // startThreadFromDraft settles the receipt before returning a cancellation.
          await draftSubmission.settleClientSubmission(clientSubmissionId, "failed");
          return result;
        },
      );
      const first = form(onStart);
      fireEvent.click(screen.getByRole("button", { name: "Send fixture" }));
      await waitFor(() => expect(onStart).toHaveBeenCalledOnce());
      first.unmount();
      const reopened = form(onStart);
      expect(screen.getByRole("textbox")).not.toHaveTextContent("Preserve this prompt");

      await act(async () => {
        if (outcome === "cancelled") launch.resolve(outcome);
        else
          launch.reject(
            new RemoteClientError("Unknown delivery", 409, "command_outcome_uncertain"),
          );
      });
      await waitFor(() =>
        expect(screen.getByRole("textbox")).toHaveTextContent("Preserve this prompt"),
      );
      expect(useAppStore.getState().draftContents[project.id]).toEqual(draft);
      expect(screen.getByText("notes.txt")).toBeVisible();
      const expectedStates = outcome === "cancelled" ? [] : ["uncertain"];
      await waitFor(async () => {
        const records = await listClientSubmissions();
        expect(records.map(({ state }) => state)).toEqual(expectedStates);
      });
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Restore a copy" }) !== null).toBe(
          outcome === "uncertain",
        ),
      );
      reopened.unmount();
    } finally {
      report.mockRestore();
    }
  },
);

it("keeps an uncertain draft launch visible and blocks retry until its saved copy is discarded", async () => {
  const report = vi.spyOn(toast, "danger").mockReturnValue("test-toast");
  try {
    const onStart = vi
      .fn<() => Promise<"accepted" | void>>()
      .mockRejectedValueOnce(
        new RemoteClientError("Unknown delivery", 409, "command_outcome_uncertain"),
      )
      .mockResolvedValueOnce("accepted");
    const first = form(onStart);
    fireEvent.click(screen.getByRole("button", { name: "Send fixture" }));
    await waitFor(() => expect(onStart).toHaveBeenCalledOnce());
    await waitFor(async () =>
      expect(await listClientSubmissions()).toEqual([
        expect.objectContaining({ state: "uncertain" }),
      ]),
    );
    expect(await screen.findByRole("button", { name: "Restore a copy" })).toBeVisible();
    const before = composerDraftStorage()!.currentIdentity("project", project.id);
    first.unmount();
    const second = form(onStart);
    expect(composerDraftStorage()!.currentIdentity("project", project.id)).toEqual(before);
    expect(await screen.findByRole("button", { name: "Discard saved copy" })).toBeVisible();
    report.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Send fixture" }));
    await waitFor(() => expect(report).toHaveBeenCalled());
    expect(onStart).toHaveBeenCalledOnce();
    expect(await listClientSubmissions()).toEqual([
      expect.objectContaining({ state: "uncertain" }),
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Discard saved copy" }));
    await waitFor(async () => expect(await listClientSubmissions()).toEqual([]));
    fireEvent.click(screen.getByRole("button", { name: "Send fixture" }));
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(2));
    await waitFor(async () => expect(await listClientSubmissions()).toEqual([]));
    expect(useAppStore.getState().draftContents[project.id]).toBeUndefined();
    second.unmount();
  } finally {
    report.mockRestore();
  }
});

it("captures browser focus before attachment preparation and keeps it out of recovery storage", async () => {
  let activeTab = 4;
  const capture = vi.fn<TurnClientContextCapture>(async () => ({
    browserFocus: { activeTab: { tabId: activeTab, title: "Page" } },
  }));
  let finish!: () => void;
  let rejectStart!: (error: Error) => void;
  const materialize = vi.spyOn(draftSubmission, "materializeDraftSegments").mockImplementationOnce(
    (_target, segments) =>
      new Promise((resolve) => {
        finish = () => resolve([...segments]);
      }),
  );
  const report = vi.spyOn(toast, "danger").mockReturnValue("test-toast");
  try {
    const onStart = vi.fn<() => Promise<void>>(
      () =>
        new Promise((_resolve, reject) => {
          rejectStart = reject;
        }),
    );
    const view = form(onStart, capture);
    fireEvent.click(screen.getByRole("button", { name: "Send fixture" }));
    expect(capture).toHaveBeenCalledOnce();
    activeTab = 8;
    await waitFor(() => expect(materialize).toHaveBeenCalledOnce());
    await act(async () => finish());
    await waitFor(() =>
      expect(onStart).toHaveBeenCalledWith(
        expect.objectContaining({
          clientContext: { browserFocus: { activeTab: { tabId: 4, title: "Page" } } },
        }),
      ),
    );
    const records = await listClientSubmissions();
    expect(records[0]?.content).toEqual(
      expect.objectContaining({
        configuration: expect.not.objectContaining({ clientContext: expect.anything() }),
      }),
    );
    expect(records[0]?.fingerprint).not.toContain("browserFocus");
    await act(async () => {
      rejectStart(new RemoteClientError("Unknown delivery", 409, "command_outcome_uncertain"));
    });
    await waitFor(async () =>
      expect(await listClientSubmissions()).toEqual([
        expect.objectContaining({ state: "uncertain" }),
      ]),
    );
    view.unmount();
  } finally {
    materialize.mockRestore();
    report.mockRestore();
  }
});

it("retains the draft when required submit-time context rejects", async () => {
  const capture = vi
    .fn<TurnClientContextCapture>()
    .mockRejectedValue(new Error("context unavailable"));
  const report = vi.spyOn(toast, "danger").mockReturnValue("test-toast");
  try {
    const onStart = vi.fn<() => Promise<void>>();
    const view = form(onStart, capture);
    fireEvent.click(screen.getByRole("button", { name: "Send fixture" }));
    await waitFor(() => expect(report).toHaveBeenCalledWith("context unavailable"));
    expect(onStart).not.toHaveBeenCalled();
    expect(useAppStore.getState().draftContents[project.id]).toEqual(draft);
    expect(await listClientSubmissions()).toEqual([]);
    expect(screen.queryByRole("button", { name: "Discard saved copy" })).toBeNull();
    view.unmount();
  } finally {
    report.mockRestore();
  }
});
