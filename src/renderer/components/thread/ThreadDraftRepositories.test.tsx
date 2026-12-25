import "@/renderer/testUtils/clientDraftDatabase";
import "@/renderer/components/providers/bootstrap";
import type { ComponentProps, ReactNode } from "react";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "@heroui/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentStatus, ProjectRepositories } from "@/shared/contracts";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import {
  testRepositories,
  testRepository,
  testStatus,
  workspaceProject as project,
} from "@/renderer/testUtils/repositories";

const { listProjectRepositories } = vi.hoisted(() => ({
  listProjectRepositories: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => false,
  isQuickComposerWindow: () => false,
  isMac: () => true,
  isWindows: () => false,
  readBridge: () => ({
    platform: "darwin",
    listProjectRepositories,
    getGitStatus: async () => testStatus(),
    gitListBranches: async () => ({
      current: "main",
      branches: [{ name: "main", isRemote: false }],
    }),
    scanSkills: async () => ({ skills: [], effectiveSkillIds: [], issues: [] }),
    onSupervisorEvent: () => () => undefined,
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

import { useAppStore } from "@/renderer/state/appStore";
import { composerDraftStorage } from "@/renderer/state/composerDraftStorage";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  __resetProjectRepositoriesForTest,
  loadProjectRepositories,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { __resetRepositoryBranchesForTest } from "@/renderer/state/projectRepositories/repositoryBranches";
import {
  __resetRepositorySelectionForTest,
  recordRepositoryFailure,
  updateRepositoryDraft,
} from "@/renderer/state/projectRepositories/repositorySelectionStore";
import { ThreadDraftComposerArea } from "./ThreadDraftComposerArea";

type OnStart = ComponentProps<typeof ThreadDraftComposerArea>["onStart"];

const agent = {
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
} as unknown as AgentStatus;

function form(onStart: OnStart, worktreeMode = true) {
  render(
    <ThreadDraftComposerArea
      project={project}
      selectedAgent={agent}
      config={{ model: "test" }}
      controls={[]}
      compact={false}
      paneCount={1}
      gitBranch="main"
      worktreeMode={worktreeMode}
      supportsModePicker={false}
      presentationMode="gui"
      onConfigChange={() => {}}
      onWorktreeModeChange={() => {}}
      onSwitchBranch={() => {}}
      onRememberPresentationMode={() => {}}
      onStart={onStart}
    />,
  );
}

async function known(data: ProjectRepositories) {
  listProjectRepositories.mockResolvedValue(data);
  await loadProjectRepositories(project.id);
}

const both = [testRepository("api"), testRepository("web-app")];
const send = () => screen.getByRole<HTMLButtonElement>("button", { name: "Send fixture" });

beforeEach(async () => {
  vi.spyOn(toast, "danger").mockReturnValue("test-toast");
  __resetProjectRepositoriesForTest();
  __resetRepositoryBranchesForTest();
  __resetRepositorySelectionForTest();
  useGitStore.setState({ statuses: {}, branches: {} });
  useAppStore.setState({
    projects: [project],
    threads: [],
    draftContents: {},
    draftContentDiscardRequests: {},
    pendingComposerSeeds: {},
    pendingDraftWorktreeSelections: {},
  });
  useAppStore.getState().saveDraftContent(project.id, {
    segments: [{ kind: "text", content: "Fix the login" }],
    attachments: [
      { id: "file", name: "notes.txt", path: "/notes.txt", isImage: false, mimeType: "text/plain" },
    ],
  });
  await composerDraftStorage()!.flushRequired();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps the prompt, files and repositories when a worktree could not be made", async () => {
  await known(testRepositories("folder", both));
  updateRepositoryDraft(project.id, { selected: ["web-app"] });
  const onStart = vi.fn<OnStart>(async () => {
    const message = "web-app: not enough disk space";
    recordRepositoryFailure(project.id, { message, threadId: "thread-1" });
    throw new RemoteClientError(message, 422, "repository_worktree_failed");
  });
  form(onStart);
  await screen.findByText("web-app from main");
  fireEvent.click(send());
  await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
  expect(onStart.mock.calls[0]?.[0]).toMatchObject({
    worktreeIsNewBranch: true,
    repositoryLaunch: { selections: [{ repositoryId: "web-app", baseBranch: "main" }] },
  });
  await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByRole("alert").textContent).toContain("web-app: not enough disk space");
  expect(screen.getByRole("textbox")).toHaveTextContent("Fix the login");
  expect(screen.getByText("notes.txt")).toBeInTheDocument();
  expect(screen.getByText("web-app from main")).toBeInTheDocument();
});

it("tries again with the changes and the same operation after the composer was replaced", async () => {
  await known(testRepositories("folder", both));
  useAppStore.getState().saveDraftContent(project.id, {
    segments: [],
    attachments: [
      { id: "file", name: "notes.txt", path: "/notes.txt", isImage: false, mimeType: "text/plain" },
    ],
  });
  useAppStore.getState().setPendingDraftWorktreeSelection(project.id, {
    branch: "main",
    isWorktree: true,
    transferUncommitted: true,
  });
  const onStart = vi.fn<OnStart>(async (input) => {
    if (onStart.mock.calls.length > 1) return "accepted" as const;
    // The new thread takes the place of the composer while it launches.
    cleanup();
    const message = "connection lost";
    recordRepositoryFailure(project.id, { message, threadId: "thread-1" }, input.repositoryLaunch);
    throw new Error(message);
  });
  form(onStart);
  await screen.findByText("api, web-app from main");
  await waitFor(() => expect(useAppStore.getState().pendingDraftWorktreeSelections).toEqual({}));
  await waitFor(() => expect(send().disabled).toBe(false));
  fireEvent.click(send());
  await waitFor(() =>
    expect(useAppStore.getState().pendingDraftWorktreeSelections).toHaveProperty(project.id),
  );
  form(onStart);
  const retry = await screen.findByRole<HTMLButtonElement>("button", { name: "Try again" });
  // A prompt of only files is enough.
  await waitFor(() => expect(retry.disabled).toBe(false));
  fireEvent.click(retry);
  await waitFor(() => expect(onStart).toHaveBeenCalledTimes(2));
  const [first, second] = onStart.mock.calls.map(([input]) => input);
  expect(first?.worktreeTransferUncommitted).toBe(true);
  expect(second?.worktreeTransferUncommitted).toBe(true);
  expect(second?.repositoryLaunch).toEqual(first?.repositoryLaunch);
});

it("does not send while a base branch is missing", async () => {
  await known(
    testRepositories("folder", [both[0]!, testRepository("web-app", { baseBranch: "develop" })]),
  );
  form(vi.fn<OnStart>());
  await screen.findByText("web-app needs a branch");
  expect(send().disabled).toBe(true);
});

it("launches a worktree of the project's own repository when nothing else is ticked", async () => {
  await known(testRepositories("superproject", [testRepository(""), testRepository("api")]));
  updateRepositoryDraft(project.id, { selected: [] });
  const onStart = vi.fn<OnStart>(async () => "accepted" as const);
  form(onStart);
  await screen.findByText("acme-workspace from main");
  await waitFor(() => expect(send().disabled).toBe(false));
  fireEvent.click(send());
  await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
  expect(onStart.mock.calls[0]?.[0]).toMatchObject({
    worktreeIsNewBranch: true,
    repositoryLaunch: { selections: [{ repositoryId: "", baseBranch: "main" }] },
  });
});

it("offers only a worktree when the folders are apart", async () => {
  await known(testRepositories("separate", both));
  form(vi.fn<OnStart>(), false);
  await screen.findByText("api, web-app from main");
  expect(screen.getByText("Worktree")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Worktree mode" })).toBeNull();
});

it("launches a single repository as before, without another request", async () => {
  await known(testRepositories("single", [testRepository("")]));
  const onStart = vi.fn<OnStart>(async () => "accepted" as const);
  form(onStart);
  expect(screen.getByRole("button", { name: "Select branch" })).toBeInTheDocument();
  await waitFor(() => expect(listProjectRepositories).toHaveBeenCalled());
  listProjectRepositories.mockClear();
  fireEvent.click(send());
  await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
  expect(onStart.mock.calls[0]?.[0]).not.toHaveProperty("repositoryLaunch");
  expect(listProjectRepositories).not.toHaveBeenCalled();
});
