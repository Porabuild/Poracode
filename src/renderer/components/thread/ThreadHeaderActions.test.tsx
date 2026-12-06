import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { groupExperiment } from "@/shared/test/threadGroups";
import { AppProvider } from "@/renderer/components/ui/provider";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useThreadTransferStore } from "@/renderer/state/threadTransferStore";
import { useWorktreeDeleteStore } from "@/renderer/state/worktreeDeleteStore";
import { ThreadHeaderActions } from "./ThreadHeaderActions";

const windowActions = vi.hoisted(() => ({
  available: true,
  open: vi.fn<(thread: Thread) => void>(),
  returnToMain: vi.fn<(threadId: string) => void>(),
}));

vi.mock("@/renderer/actions/threadWindowActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/threadWindowActions")>()),
  canOpenThreadWindow: () => windowActions.available,
  openThreadWindow: windowActions.open,
  returnThreadToMainWindow: windowActions.returnToMain,
}));

const threadActions = vi.hoisted(() => ({
  continueInProvider: vi.fn<(threadId: string) => void>(),
  openThread: vi.fn<(threadId: string) => void>(),
}));
vi.mock("@/renderer/actions/threadActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/threadActions")>()),
  continueInProvider: threadActions.continueInProvider,
  openThread: threadActions.openThread,
}));

const installedAgents = vi.hoisted(() => ({ list: [] as { kind: string }[] }));
vi.mock("@/renderer/hooks/uiSelectors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/hooks/uiSelectors")>()),
  useThreadAgentStatuses: () => installedAgents.list,
}));

const transferAvailability = vi.hoisted(() => ({ available: false }));
vi.mock("@/renderer/hooks/useThreadTransferAvailable", () => ({
  useThreadTransferAvailable: () => transferAvailability.available,
}));

const project: Project = {
  id: "p1",
  name: "Poracode",
  location: { kind: "windows", path: "C:\\repo" },
  createdAt: "2026-07-01T00:00:00.000Z",
  scripts: { actions: [{ id: "build", name: "Build" }] },
} as Project;

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "t1",
    projectId: project.id,
    title: "Thread",
    status: "idle",
    attention: "none",
    done: false,
    starred: false,
    archived: false,
    presentationMode: "gui",
    agentKind: "claude",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  } as Thread;
}

function seed(target: Thread) {
  useAppStore.setState({
    projects: [project],
    threads: [target],
    view: { kind: "thread", panes: [target.id] },
  });
}

function renderActions(
  target: Thread,
  options: {
    surface?: "main" | "window";
    canContinueInProvider?: boolean;
    runtimeDebug?: { isOpen: boolean; onToggle: () => void };
  } = {},
) {
  seed(target);
  return render(
    <AppProvider>
      <ThreadHeaderActions
        thread={target}
        surface={options.surface ?? "main"}
        onRename={vi.fn<() => void>()}
        canContinueInProvider={options.canContinueInProvider ?? true}
        {...(options.runtimeDebug ? { runtimeDebug: options.runtimeDebug } : {})}
      />
    </AppProvider>,
  );
}

async function openMenu() {
  const trigger = screen.getByRole("button", { name: "Thread actions" });
  fireEvent.click(trigger);
  const menu = await screen.findByRole("menu");
  return { trigger, menu };
}

const hoverOpen = 250;
const hoverClose = 200;
const settle = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

describe("ThreadHeaderActions", () => {
  afterEach(() => {
    delete document.documentElement.dataset.poracodeDragActive;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    windowActions.available = true;
    installedAgents.list = [];
    useExperimentStore.setState({ experiments: {} });
    useGitStore.setState({ statuses: {}, worktreeStatuses: {} });
    useSharedSettings.setState({ workspaces: [] } as never);
    useWorktreeDeleteStore.setState({ dialog: null });
    useThreadTransferStore.setState({ sourceThreadId: null });
    transferAvailability.available = false;
  });

  it("replaces the direct header shortcuts with an accessible actions menu", async () => {
    const target = thread({ worktreePath: "C:\\repo\\worktree" });
    renderActions(target);
    const { trigger, menu } = await openMenu();

    expect(screen.queryByRole("button", { name: "Mark done" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue in another provider" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open in new window" })).toBeNull();
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(menu).toBeInTheDocument();

    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
    for (const label of [
      "New Thread in Worktree",
      "Git",
      "Run",
      "Rename",
      "Open in New Window",
      "Unload Thread",
      "Mark Done",
      "Pin to top",
      "Fork thread",
      "Continue in...",
      "Archive Thread",
      "Delete Thread",
    ]) {
      expect(screen.getByRole("menuitem", { name: label })).toBeInTheDocument();
    }

    fireEvent.click(screen.getByRole("menuitem", { name: "Open in New Window" }));
    expect(windowActions.open).toHaveBeenCalledExactlyOnceWith(target);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("restores focus to the trigger when Escape closes the menu", async () => {
    const target = thread();
    renderActions(target);
    const { trigger } = await openMenu();

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("returns from a submenu to the parent menu on Escape", async () => {
    renderActions(thread());
    fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));

    const submenuTrigger = await screen.findByRole("menuitem", { name: "Move to Worktree" });
    fireEvent.pointerEnter(submenuTrigger, { pointerType: "mouse" });
    const submenuItem = await screen.findByRole("menuitem", { name: "Clean Worktree" });
    act(() => submenuItem.focus());

    fireEvent.keyDown(submenuItem, { key: "Escape" });

    await waitFor(() =>
      expect(screen.queryByRole("menuitem", { name: "Clean Worktree" })).toBeNull(),
    );
    expect(screen.getByRole("menuitem", { name: "Move to Worktree" })).toBeInTheDocument();
  });

  it("keeps a newly opened menu alive when another pane's actions trigger is pressed", async () => {
    const firstThread = thread({ id: "t1", title: "First" });
    const secondThread = thread({ id: "t2", title: "Second" });
    useAppStore.setState({
      projects: [project],
      threads: [firstThread, secondThread],
      view: { kind: "thread", panes: [firstThread.id, secondThread.id] },
    });
    render(
      <AppProvider>
        <div data-testid="first">
          <ThreadHeaderActions
            thread={firstThread}
            onRename={vi.fn<() => void>()}
            canContinueInProvider
          />
        </div>
        <div data-testid="second">
          <ThreadHeaderActions
            thread={secondThread}
            onRename={vi.fn<() => void>()}
            canContinueInProvider
          />
        </div>
      </AppProvider>,
    );
    const first = within(screen.getByTestId("first")).getByRole("button", {
      name: "Thread actions",
    });
    const second = within(screen.getByTestId("second")).getByRole("button", {
      name: "Thread actions",
    });

    fireEvent.click(first);
    await screen.findByRole("menuitem", { name: "Rename" });
    fireEvent.pointerDown(second, { pointerType: "mouse", button: 0 });
    fireEvent.mouseDown(second, { button: 0 });
    act(() => second.focus());
    fireEvent.pointerUp(second, { pointerType: "mouse", button: 0 });
    fireEvent.mouseUp(second, { button: 0 });
    fireEvent.click(second);
    await settle(30);

    expect(first).toHaveAttribute("aria-expanded", "false");
    expect(second).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
  });

  it("leaves focus on an input clicked outside the menu", async () => {
    const target = thread();
    seed(target);
    render(
      <AppProvider>
        <ThreadHeaderActions thread={target} onRename={vi.fn<() => void>()} canContinueInProvider />
        <input aria-label="outside input" />
      </AppProvider>,
    );
    await openMenu();

    const input = screen.getByRole("textbox", { name: "outside input" });
    await act(async () => {
      fireEvent.pointerDown(input, { button: 0, pointerType: "mouse" });
      fireEvent.mouseDown(input, { button: 0 });
      input.focus();
      fireEvent.pointerUp(input, { button: 0, pointerType: "mouse" });
      fireEvent.mouseUp(input, { button: 0 });
      fireEvent.click(input, { button: 0 });
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(input).toHaveFocus());
  });

  it("offers project Git and Run on a main-checkout thread", async () => {
    renderActions(thread());
    await openMenu();

    expect(screen.getByRole("menuitem", { name: "Git" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Run" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "New Thread in Worktree" })).toBeNull();
  });

  it("keeps Home threads free of project actions", async () => {
    const homeProject = {
      ...project,
      id: HOME_PROJECT_ID,
      name: "Home",
    } as Project;
    const target = thread({ projectId: HOME_PROJECT_ID });
    useAppStore.setState({
      projects: [homeProject],
      threads: [target],
      view: { kind: "thread", panes: [target.id] },
    });
    render(
      <AppProvider>
        <ThreadHeaderActions thread={target} onRename={vi.fn<() => void>()} canContinueInProvider />
      </AppProvider>,
    );
    await openMenu();

    expect(screen.getByRole("menuitem", { name: "Move to Worktree" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Git" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Run" })).toBeNull();
  });

  it("uses the latest subscribed thread for dynamic labels while open", async () => {
    const target = thread();
    renderActions(target);
    await openMenu();

    expect(screen.getByRole("menuitem", { name: "Pin to top" })).toBeInTheDocument();
    act(() => {
      useAppStore.setState({
        threads: [{ ...target, starred: true, done: true }],
      });
    });

    expect(await screen.findByRole("menuitem", { name: "Unpin" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Unmark Done" })).toBeInTheDocument();
  });

  it("keeps experiment candidates on their own guarded actions", async () => {
    const experiment = groupExperiment();
    useExperimentStore.setState({ experiments: { [experiment.id]: experiment } });
    const target = thread({ groupId: experiment.id });
    renderActions(target);
    await openMenu();

    expect(screen.getByRole("menuitem", { name: "Open experiment board" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Pin to top" })).toBeInTheDocument();
    for (const label of [
      "Move to Worktree",
      "Git",
      "Run",
      "Mark Done",
      "Fork thread",
      "Continue in...",
      "Archive Thread",
      "Delete Thread",
    ]) {
      expect(screen.queryByRole("menuitem", { name: label })).toBeNull();
    }
  });

  it("keeps Continue in only when the pane can open its dialog", async () => {
    const target = thread();
    renderActions(target);
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "Continue in..." })).toBeInTheDocument();
  });

  it("omits Continue in without a pane callback", async () => {
    const target = thread();
    renderActions(target, { canContinueInProvider: false });
    await openMenu();
    expect(screen.queryByRole("menuitem", { name: "Continue in..." })).toBeNull();
  });

  it("opens the pane's continue dialog without sidebar navigation", async () => {
    installedAgents.list = [{ kind: "another-provider" }];
    const target = thread();
    const onOpenContinueDialog = vi.fn<() => void>();
    seed(target);
    render(
      <AppProvider>
        <ThreadHeaderActions
          thread={target}
          onRename={vi.fn<() => void>()}
          canContinueInProvider
          onOpenContinueDialog={onOpenContinueDialog}
        />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Continue in..." }));

    expect(onOpenContinueDialog).toHaveBeenCalledOnce();
    expect(threadActions.continueInProvider).not.toHaveBeenCalled();
    expect(threadActions.openThread).not.toHaveBeenCalled();
    expect(useAppStore.getState().view).toEqual({ kind: "thread", panes: [target.id] });
  });

  it("keeps the sidebar continue handler when the header has no callback", async () => {
    installedAgents.list = [{ kind: "another-provider" }];
    const target = thread();
    renderActions(target);
    await openMenu();

    fireEvent.click(screen.getByRole("menuitem", { name: "Continue in..." }));
    expect(threadActions.continueInProvider).toHaveBeenCalledExactlyOnceWith(target.id);
  });

  it("offers Open in New Window only when the surface supports it", async () => {
    windowActions.available = false;
    const target = thread();
    renderActions(target);
    await openMenu();
    expect(screen.queryByRole("menuitem", { name: "Open in New Window" })).toBeNull();
  });

  it("invokes Rename and Delete's confirmation from the menu", async () => {
    const target = thread();
    const onRename = vi.fn<() => void>();
    seed(target);
    render(
      <AppProvider>
        <ThreadHeaderActions thread={target} onRename={onRename} canContinueInProvider />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    expect(onRename).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete Thread" }));
    expect(useWorktreeDeleteStore.getState().dialog).toMatchObject({
      kind: "single-thread",
      threadId: target.id,
      projectId: target.projectId,
    });
  });

  it("keeps detached windows on local actions and the way back", async () => {
    const target = thread();
    renderActions(target, { surface: "window" });
    const { trigger } = await openMenu();

    expect(screen.queryByRole("button", { name: "Move back to main window" })).toBeNull();
    for (const label of ["Rename", "Mark Done", "Pin to top", "Move back to main window"]) {
      expect(screen.getByRole("menuitem", { name: label })).toBeInTheDocument();
    }
    for (const label of [
      "Open in New Window",
      "Unload Thread",
      "Continue in...",
      "Fork thread",
      "Move to Worktree",
      "Archive Thread",
      "Delete Thread",
    ]) {
      expect(screen.queryByRole("menuitem", { name: label })).toBeNull();
    }

    fireEvent.click(screen.getByRole("menuitem", { name: "Move back to main window" }));
    expect(windowActions.returnToMain).toHaveBeenCalledExactlyOnceWith(target.id);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("keeps machine transfer in the main pane header", async () => {
    transferAvailability.available = true;
    const target = thread();
    renderActions(target);
    await openMenu();

    fireEvent.click(screen.getByRole("menuitem", { name: /Move to another machine/ }));
    expect(useThreadTransferStore.getState().sourceThreadId).toBe(target.id);
  });

  it("does not offer machine transfer in a detached window", async () => {
    transferAvailability.available = true;
    renderActions(thread(), { surface: "window" });
    await openMenu();

    expect(screen.queryByRole("menuitem", { name: /Move to another machine/ })).toBeNull();
  });

  it("opens a deliberate mouse hover without moving focus out of the composer", async () => {
    const target = thread();
    seed(target);
    render(
      <AppProvider>
        <input aria-label="composer" />
        <ThreadHeaderActions thread={target} onRename={vi.fn<() => void>()} canContinueInProvider />
      </AppProvider>,
    );
    const input = screen.getByRole("textbox", { name: "composer" });
    input.focus();
    const trigger = screen.getByRole("button", { name: "Thread actions" });

    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(screen.queryByRole("menu")).toBeNull();

    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeNull(), {
      timeout: hoverOpen + 800,
    });
    expect(input).toHaveFocus();
  });

  it("dismisses a hover-opened menu with Escape without moving composer focus", async () => {
    const target = thread();
    seed(target);
    render(
      <AppProvider>
        <input aria-label="composer" />
        <ThreadHeaderActions thread={target} onRename={vi.fn<() => void>()} canContinueInProvider />
      </AppProvider>,
    );
    const input = screen.getByRole("textbox", { name: "composer" });
    input.focus();
    const trigger = screen.getByRole("button", { name: "Thread actions" });

    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    await screen.findByRole("menu", {}, { timeout: hoverOpen + 800 });
    expect(input).toHaveFocus();

    fireEvent.keyDown(input, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(input).toHaveFocus();
  });

  it("does not hover-open for touch pointers or during a pane drag", async () => {
    renderActions(thread());
    const trigger = screen.getByRole("button", { name: "Thread actions" });

    fireEvent.pointerEnter(trigger, { pointerType: "touch" });
    await settle(hoverOpen + 100);
    expect(screen.queryByRole("menu")).toBeNull();

    document.documentElement.dataset.poracodeDragActive = "true";
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    await settle(hoverOpen + 100);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps a hover-opened menu through the portaled menu and closes after leaving it", async () => {
    renderActions(thread());
    const trigger = screen.getByRole("button", { name: "Thread actions" });

    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    const menu = await screen.findByRole("menu", {}, { timeout: hoverOpen + 800 });

    fireEvent.pointerMove(menu, { pointerType: "mouse" });
    await settle(hoverClose + 100);
    expect(screen.queryByRole("menu")).not.toBeNull();

    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull(), {
      timeout: hoverClose + 800,
    });
  });

  it("keeps a hover-opened menu open while the pointer is in a portaled submenu", async () => {
    renderActions(thread());
    const trigger = screen.getByRole("button", { name: "Thread actions" });

    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    await screen.findByRole("menu", {}, { timeout: hoverOpen + 800 });

    fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Move to Worktree" }));
    const submenuItem = await screen.findByRole("menuitem", { name: "Clean Worktree" });

    fireEvent.pointerOver(submenuItem, { pointerType: "mouse" });
    await settle(hoverClose + 100);

    expect(screen.getByRole("menuitem", { name: "Clean Worktree" })).toBeInTheDocument();
  });

  it("returns to the pre-hover focus after pointer browsing moved focus into the menu", async () => {
    const target = thread();
    seed(target);
    render(
      <AppProvider>
        <input aria-label="composer" />
        <ThreadHeaderActions thread={target} onRename={vi.fn<() => void>()} canContinueInProvider />
      </AppProvider>,
    );
    const input = screen.getByRole("textbox", { name: "composer" });
    input.focus();

    fireEvent.pointerEnter(screen.getByRole("button", { name: "Thread actions" }), {
      pointerType: "mouse",
    });
    await screen.findByRole("menu", {}, { timeout: hoverOpen + 800 });
    fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Move to Worktree" }));
    const submenuItem = await screen.findByRole("menuitem", { name: "Clean Worktree" });
    act(() => submenuItem.focus());

    fireEvent.pointerMove(document.body, { pointerType: "mouse" });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull(), {
      timeout: hoverClose + 800,
    });
    await waitFor(() => expect(input).toHaveFocus());
  });

  it("restores pre-hover focus when Escape closes after pointer browsing", async () => {
    const target = thread();
    seed(target);
    render(
      <AppProvider>
        <input aria-label="composer" />
        <ThreadHeaderActions thread={target} onRename={vi.fn<() => void>()} canContinueInProvider />
      </AppProvider>,
    );
    const input = screen.getByRole("textbox", { name: "composer" });
    input.focus();

    fireEvent.pointerEnter(screen.getByRole("button", { name: "Thread actions" }), {
      pointerType: "mouse",
    });
    await screen.findByRole("menu", {}, { timeout: hoverOpen + 800 });
    const item = screen.getByRole("menuitem", { name: "Rename" });
    act(() => item.focus());

    fireEvent.keyDown(item, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(input).toHaveFocus());
  });

  it("executes an action clicked in a hover-opened menu", async () => {
    const target = thread();
    const onRename = vi.fn<() => void>();
    seed(target);
    render(
      <AppProvider>
        <ThreadHeaderActions thread={target} onRename={onRename} canContinueInProvider />
      </AppProvider>,
    );

    fireEvent.pointerEnter(screen.getByRole("button", { name: "Thread actions" }), {
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));

    expect(onRename).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("gives a keyboard explicit open the normal first-item menu focus", async () => {
    renderActions(thread());
    const trigger = screen.getByRole("button", { name: "Thread actions" });
    trigger.focus();

    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyUp(trigger, { key: "Enter" });
    const menu = await screen.findByRole("menu");

    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
    expect(screen.getByRole("menuitem", { name: "Move to Worktree" })).toHaveFocus();
  });

  it("toggles the runtime debug panel from the main header menu", async () => {
    const onToggle = vi.fn<() => void>();
    renderActions(thread(), { runtimeDebug: { isOpen: false, onToggle } });
    await openMenu();

    fireEvent.click(screen.getByRole("menuitem", { name: "Show runtime debug panel" }));

    expect(onToggle).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("offers the active runtime debug toggle in a detached window menu", async () => {
    const onToggle = vi.fn<() => void>();
    renderActions(thread(), {
      surface: "window",
      runtimeDebug: { isOpen: true, onToggle },
    });
    await openMenu();

    fireEvent.click(screen.getByRole("menuitem", { name: "Hide runtime debug panel" }));

    expect(onToggle).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });
});
