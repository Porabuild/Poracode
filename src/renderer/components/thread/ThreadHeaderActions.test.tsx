import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { groupExperiment } from "@/shared/test/threadGroups";
import { AppProvider } from "@/renderer/components/ui/provider";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { testRepositories, testRepository, testStatus } from "@/renderer/testUtils/repositories";
import { useAppStore } from "@/renderer/state/appStore";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  __resetProjectRepositoriesForTest,
  useProjectRepositoriesStore,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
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
    menuEnabled?: boolean;
    dragHandleRef?: ((element: Element | null) => void) | undefined;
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
        {...(options.menuEnabled !== undefined ? { menuEnabled: options.menuEnabled } : {})}
        {...(options.dragHandleRef ? { dragHandleRef: options.dragHandleRef } : {})}
        {...(options.runtimeDebug ? { runtimeDebug: options.runtimeDebug } : {})}
      />
    </AppProvider>,
  );
}

async function openMenu() {
  const trigger = screen.getByRole("button", { name: /^Thread actions:/ });
  fireEvent.click(trigger);
  const menu = await screen.findByRole("menu");
  return { trigger, menu };
}

const settle = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

describe("ThreadHeaderActions", () => {
  afterEach(() => {
    cleanup();
    __resetProjectRepositoriesForTest();
    vi.unstubAllGlobals();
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

  it("replaces the direct header shortcuts with an accessible breadcrumb actions button", async () => {
    const target = thread({ title: "Breadcrumb thread", worktreePath: "C:\\repo\\worktree" });
    renderActions(target);
    const { trigger, menu } = await openMenu();

    expect(screen.queryByRole("button", { name: "Mark Done" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue in another provider" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open in new window" })).toBeNull();
    expect(trigger).toHaveAttribute("data-poracode-thread-actions", "");
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveClass(
      "h-6",
      "rounded-[5px]",
      "text-xs",
      "font-normal",
      "text-foreground",
    );
    expect(trigger.querySelectorAll("button")).toHaveLength(0);
    expect(within(trigger).getByText("Breadcrumb thread")).toBeInTheDocument();
    expect(trigger).toHaveAccessibleName("Thread actions: Breadcrumb thread · claude: Idle");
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
    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));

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

  it("offers to bring changes that are only in a repository inside the project", async () => {
    const api = testRepository("api", { location: { kind: "windows", path: "C:\\repo\\api" } });
    vi.stubGlobal("poracode", {
      ...window.poracode,
      setWindowChrome: async () => undefined,
      listProjectRepositories: async () =>
        testRepositories("superproject", [testRepository(""), api]),
      getGitStatus: async () => testStatus(["a.ts"]),
    });
    useProjectRepositoriesStore.setState({
      entries: {
        [project.id]: {
          data: testRepositories("superproject", [testRepository(""), api]),
          loading: false,
        },
      },
    });
    useGitStore.setState({ statuses: { [project.id]: testStatus() } });
    renderActions(thread());
    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));
    const submenu = await screen.findByRole("menuitem", { name: "Move to Worktree" });
    fireEvent.pointerEnter(submenu, { pointerType: "mouse" });
    expect(
      await screen.findByRole("menuitem", { name: "Bring Uncommitted Changes" }),
    ).toBeInTheDocument();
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
      name: /^Thread actions:/,
    });
    const second = within(screen.getByTestId("second")).getByRole("button", {
      name: /^Thread actions:/,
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

    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));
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
    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    expect(onRename).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));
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

  it("does not open on pointer hover", async () => {
    renderActions(thread());
    const trigger = screen.getByRole("button", { name: /^Thread actions:/ });

    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    await settle(350);

    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("toggles the menu closed when the breadcrumb button is clicked again", async () => {
    renderActions(thread());
    const { trigger } = await openMenu();

    fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 });
    fireEvent.mouseDown(trigger, { button: 0 });
    fireEvent.pointerUp(trigger, { pointerType: "mouse", button: 0 });
    fireEvent.mouseUp(trigger, { button: 0 });
    fireEvent.click(trigger, { button: 0 });
    await settle(30);

    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("opens the menu on right-click", async () => {
    renderActions(thread());
    const trigger = screen.getByRole("button", { name: /^Thread actions:/ });

    fireEvent.contextMenu(trigger, { clientX: 80, clientY: 24 });

    expect(await screen.findByRole("menu")).toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("gives explicit keyboard opens (Enter, ArrowDown, Space when static) first-item focus", async () => {
    renderActions(thread());
    const trigger = screen.getByRole("button", { name: /^Thread actions:/ });

    for (const key of ["Enter", "ArrowDown", " "]) {
      act(() => trigger.focus());
      fireEvent.keyDown(trigger, { key });
      const menu = await screen.findByRole("menu");
      await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
      expect(screen.getByRole("menuitem", { name: "Move to Worktree" })).toHaveFocus();
      fireEvent.keyDown(screen.getByRole("menuitem", { name: "Move to Worktree" }), {
        key: "Escape",
      });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
  });

  it("suppresses the trailing click after a drag and allows subsequent normal clicks", async () => {
    const target = thread();
    seed(target);
    const ui = (isDragging: boolean) => (
      <AppProvider>
        <ThreadHeaderActions
          thread={target}
          dragHandleRef={vi.fn<(element: Element | null) => void>()}
          isDragging={isDragging}
          onRename={vi.fn<() => void>()}
          canContinueInProvider
        />
      </AppProvider>
    );
    const { rerender } = render(ui(false));
    const trigger = screen.getByRole("button", { name: /^Thread actions:/ });

    fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 });
    rerender(ui(true));
    expect(trigger).toHaveClass("cursor-grabbing");
    rerender(ui(false));
    fireEvent.click(trigger, { button: 0 });
    expect(screen.queryByRole("menu")).toBeNull();

    await settle(20);
    fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 });
    fireEvent.click(trigger, { button: 0 });
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  it("reveals status details on keyboard focus and restores focus without popping the tooltip after closing", async () => {
    renderActions(thread());
    const trigger = screen.getByRole("button", { name: /^Thread actions:/ });

    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => trigger.focus());
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Status:");
    expect(tooltip).toHaveTextContent("Support:");

    fireEvent.keyDown(trigger, { key: "Enter" });
    await screen.findByRole("menu");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    await settle(20);
    expect(screen.queryByRole("tooltip")).toBeNull();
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

  it("keeps status and title tooltips disabled on hover while the menu is open", async () => {
    renderActions(thread({ title: "A long truncated thread title" }));
    const trigger = screen.getByRole("button", { name: /^Thread actions:/ });
    const titleSpan = trigger.querySelector(".poracode-thread-pane-title > span") as HTMLElement;
    Object.defineProperty(titleSpan, "scrollWidth", { configurable: true, value: 300 });
    Object.defineProperty(titleSpan, "clientWidth", { configurable: true, value: 100 });

    await openMenu();

    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    const statusTrigger = trigger.querySelector("[data-poracode-thread-status]") as HTMLElement;
    const titleTrigger = trigger.querySelector(".poracode-thread-pane-title") as HTMLElement;
    fireEvent.pointerEnter(statusTrigger, { pointerType: "mouse" });
    fireEvent.pointerEnter(titleTrigger, { pointerType: "mouse" });
    await settle(600);

    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("shows only one tooltip at a time across status focus and truncated title hover", async () => {
    renderActions(thread({ title: "Truncated thread title" }));
    const trigger = screen.getByRole("button", { name: /^Thread actions:/ });
    const titleTrigger = trigger.querySelector(".poracode-thread-pane-title") as HTMLElement;
    const titleSpan = titleTrigger.querySelector("span") as HTMLElement;
    Object.defineProperty(titleSpan, "scrollWidth", { configurable: true, value: 300 });
    Object.defineProperty(titleSpan, "clientWidth", { configurable: true, value: 100 });

    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => trigger.focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Status:");

    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(titleTrigger, { pointerType: "mouse" });
    await waitFor(() => {
      const tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]).toHaveTextContent("Truncated thread title");
      expect(tooltips[0]).not.toHaveTextContent("Status:");
    });
  });

  it("renders non-interactive drag-only and static fallbacks when the menu is disabled", () => {
    const dragTarget = thread({ title: "Drag fallback thread" });
    const { rerender } = renderActions(dragTarget, {
      menuEnabled: false,
      dragHandleRef: vi.fn<(element: Element | null) => void>(),
    });

    expect(screen.queryByRole("button", { name: /^Thread actions:/ })).toBeNull();
    const dragActivator = screen.getByRole("button", { name: /Move pane:/ });
    expect(dragActivator).toHaveAttribute("data-poracode-thread-drag-target", "");
    expect(dragActivator).toHaveAttribute("aria-labelledby");
    expect(dragActivator).not.toHaveAttribute("aria-haspopup");
    fireEvent.click(dragActivator);
    expect(screen.queryByRole("menu")).toBeNull();

    const staticTarget = thread({ title: "Static fallback thread" });
    rerender(
      <AppProvider>
        <ThreadHeaderActions
          thread={staticTarget}
          menuEnabled={false}
          onRename={vi.fn<() => void>()}
          canContinueInProvider
        />
      </AppProvider>,
    );

    expect(screen.queryByRole("button", { name: /^Thread actions:/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Hover for status details\.$/ })).toBeInTheDocument();
    fireEvent.click(screen.getByText("Static fallback thread"));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes an open menu when drag starts and accepts clicks after drag ends", async () => {
    const target = thread();
    seed(target);
    const ui = (isDragging: boolean) => (
      <AppProvider>
        <ThreadHeaderActions
          thread={target}
          dragHandleRef={vi.fn<(element: Element | null) => void>()}
          isDragging={isDragging}
          onRename={vi.fn<() => void>()}
          canContinueInProvider
        />
      </AppProvider>
    );
    const { rerender } = render(ui(false));
    const trigger = screen.getByRole("button", { name: /^Thread actions:/ });

    fireEvent.click(trigger, { button: 0 });
    expect(await screen.findByRole("menu")).toBeInTheDocument();

    fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 });
    rerender(ui(true));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveClass("cursor-grabbing");

    rerender(ui(false));
    await settle(20);
    fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 });
    fireEvent.click(trigger, { button: 0 });
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  it("keeps focus on the trigger button when clicking the nested title text to open or toggle the menu", async () => {
    renderActions(thread({ title: "Nested click target" }));
    const trigger = screen.getByRole("button", { name: /^Thread actions:/ });
    const titleTrigger = trigger.querySelector(".poracode-thread-pane-title") as HTMLElement;

    const clickTitle = () => {
      fireEvent.pointerDown(titleTrigger, { pointerType: "mouse", button: 0 });
      fireEvent.mouseDown(titleTrigger, { button: 0 });
      fireEvent.pointerUp(titleTrigger, { pointerType: "mouse", button: 0 });
      fireEvent.mouseUp(titleTrigger, { button: 0 });
      fireEvent.click(titleTrigger, { button: 0 });
    };

    clickTitle();
    expect(await screen.findByRole("menu")).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());

    clickTitle();
    expect(await screen.findByRole("menu")).toBeInTheDocument();

    clickTitle();
    await settle(30);
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());

    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  it("ignores modified or already-prevented keydowns on the trigger", async () => {
    renderActions(thread());
    const trigger = screen.getByRole("button", { name: /^Thread actions:/ });
    act(() => trigger.focus());

    fireEvent.keyDown(trigger, { key: "Enter", altKey: true });
    fireEvent.keyDown(trigger, { key: "ArrowDown", ctrlKey: true });
    fireEvent.keyDown(trigger, { key: "Enter", metaKey: true });

    const preventedArrow = createEvent.keyDown(trigger, { key: "ArrowDown" });
    preventedArrow.preventDefault();
    fireEvent(trigger, preventedArrow);

    await settle(20);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
