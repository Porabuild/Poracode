import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import type { BackgroundTask } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  resetThreadBackgroundTasksDockStore,
  useThreadBackgroundTasksDockStore,
  type FinishedBackgroundTask,
} from "@/renderer/state/threadBackgroundTasksDockStore";
import { ThreadBackgroundTasksDock } from "./ThreadBackgroundTasksDock";

async function browserPage() {
  const { page } = (await import("vitest/browser")) as unknown as {
    page: {
      viewport: (w: number, h: number) => Promise<void>;
      elementLocator: (element: Element) => {
        click: () => Promise<void>;
        hover: () => Promise<void>;
      };
    };
  };
  return page;
}

function makeTask(taskId: string, command: string, description = command): BackgroundTask {
  return {
    taskId,
    kind: "command",
    category: "command",
    description,
    command,
    startedAt: Date.now() - 16_000,
    stopAction: { id: "background-task.stop.v1", payload: { taskId, token: "run-1" } },
  };
}

function makeFinishedTask(
  index: number,
  status: "completed" | "stopped" = "completed",
): FinishedBackgroundTask {
  return {
    id: `fin-${index}:1000`,
    taskId: `fin-${index}`,
    kind: "command",
    category: "command",
    description: `node finished-worker-${index}.mjs --watch`,
    command: `node finished-worker-${index}.mjs --watch`,
    startedAt: 1_000,
    finishedAt: 29_000 + index * 1_000,
    status,
  };
}

describe("ThreadBackgroundTasksDock Chromium layout", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetThreadBackgroundTasksDockStore();
    useAppStore.setState({ runtimeBackgroundTasksByThread: {} });
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps panel task commands on one line and clamps expanded composer headers to two with viewport-safe hover-scrollable tooltips", async () => {
    const page = await browserPage();
    await page.viewport(720, 700);

    const sixLineCommand = [
      'node -e "let i = 1;',
      "console.log('bg-smoke-start');",
      "const t = setInterval(() => {",
      "console.log('bg-smoke-tick-' + i);",
      "i += 1; if (i > 90)",
      'clearInterval(t); }, 1000);"',
    ].join("\n");
    const longScrollableCommand = Array.from(
      { length: 40 },
      (_, idx) => `echo "background-task-line-${idx + 1}-very-long-segment"`,
    ).join("\n");

    useAppStore.setState({
      runtimeBackgroundTasksByThread: {
        "thread-clamp": [
          makeTask("long-6", sixLineCommand),
          makeTask("short-1", "pnpm dev"),
          makeTask("long-40", longScrollableCommand),
        ],
      },
    });

    const previousThemeMode = useSharedSettings.getState().themeMode;
    useSharedSettings.setState({ themeMode: "dark" });

    try {
      const panelView = render(
        <AppProvider>
          <div className="ml-auto w-[340px] bg-[var(--background)] p-3 text-foreground">
            <ThreadBackgroundTasksDock threadId="thread-clamp" placement="right" />
          </div>
        </AppProvider>,
      );

      // The panel titles the row by category and truncates the 6-line command to one line.
      const sixLineRow = screen
        .getByText(/node -e "let i = 1;/)
        .closest("button") as HTMLButtonElement;
      const sixLineLabel = within(sixLineRow).getByText(/node -e "let i = 1;/);
      expect(within(sixLineRow).getByText("Command")).toBeTruthy();
      expect(sixLineLabel.scrollWidth).toBeGreaterThan(sixLineLabel.clientWidth + 1);
      expect(sixLineLabel.getBoundingClientRect().height).toBeLessThanOrEqual(20);

      // The expanded row header stays on one line as well.
      fireEvent.click(sixLineRow);
      expect(sixLineRow.getAttribute("aria-expanded")).toBe("true");
      expect(sixLineLabel.scrollWidth).toBeGreaterThan(sixLineLabel.clientWidth + 1);
      expect(sixLineLabel.getBoundingClientRect().height).toBeLessThanOrEqual(20);

      // Short 1-line task opens no tooltip on keyboard focus.
      const shortRow = screen.getByRole("button", { name: "pnpm dev" });
      fireEvent.keyDown(document.body, { key: "Tab" });
      shortRow.focus();
      await waitFor(() => {
        expect(screen.queryByRole("tooltip")).toBeNull();
      });
      shortRow.blur();

      // Focusing the truncated 6-line command opens a viewport-safe tooltip containing the full command.
      fireEvent.keyDown(document.body, { key: "Tab" });
      sixLineRow.focus();
      const tooltipSix = await screen.findByRole("tooltip");
      expect(tooltipSix.textContent).toBe(sixLineCommand);
      const tooltipSixRect = tooltipSix.getBoundingClientRect();
      expect(tooltipSixRect.left).toBeGreaterThanOrEqual(0);
      expect(tooltipSixRect.right).toBeLessThanOrEqual(720);
      sixLineRow.blur();
      await waitFor(() => {
        expect(screen.queryByRole("tooltip")).toBeNull();
      });

      // Click the 40-line row (focusing the trigger button), hover away & back to open the
      // scrollable tooltip, click inside the tooltip scroller (blurring the button), verify it
      // stays open past HeroUI's 500ms close delay and scrolls, then verify Escape closes it.
      const fortyLineRow = screen
        .getByText(/background-task-line-1-/)
        .closest("button") as HTMLButtonElement;
      const outside = page.elementLocator(shortRow);
      await page.elementLocator(fortyLineRow).click();
      await outside.hover();
      await page.elementLocator(fortyLineRow).hover();
      const tooltipForty = await vi.waitFor(() => {
        const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]');
        if (!tooltip || tooltip.textContent !== longScrollableCommand) {
          throw new Error("Waiting for 40-line command tooltip");
        }
        return tooltip;
      });
      const tooltipFortyRect = tooltipForty.getBoundingClientRect();
      expect(tooltipFortyRect.height).toBeLessThanOrEqual(320);
      expect(tooltipFortyRect.left).toBeGreaterThanOrEqual(0);
      expect(tooltipFortyRect.right).toBeLessThanOrEqual(720);

      const tooltipScroller = tooltipForty.firstElementChild as HTMLElement;
      expect(getComputedStyle(tooltipScroller).overflowY).toBe("auto");
      expect(tooltipScroller.scrollHeight).toBeGreaterThan(tooltipScroller.clientHeight);

      await page.elementLocator(tooltipScroller).hover();
      fireEvent.pointerDown(tooltipScroller);
      fireEvent.mouseDown(tooltipScroller);
      fortyLineRow.blur();
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(document.querySelector<HTMLElement>('[role="tooltip"]')?.textContent).toBe(
        longScrollableCommand,
      );
      tooltipScroller.scrollTop = 100;
      expect(tooltipScroller.scrollTop).toBeGreaterThan(0);

      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByRole("tooltip")).toBeNull();
      });
      panelView.unmount();

      // Composer placement keeps collapsed headers 1-line truncated and clamps expanded to 2 lines.
      render(
        <AppProvider>
          <div className="w-[420px] bg-[var(--background)] p-3 text-foreground">
            <ThreadBackgroundTasksDock threadId="thread-clamp" placement="composer" />
          </div>
        </AppProvider>,
      );
      const composerRow = screen
        .getByText(/node -e "let i = 1;/)
        .closest("button") as HTMLButtonElement;
      const collapsedLabel = composerRow.querySelector<HTMLSpanElement>(".truncate")!;
      expect(collapsedLabel.getBoundingClientRect().height).toBeLessThanOrEqual(22);
      fireEvent.click(composerRow);
      const expandedLabel = composerRow.querySelector<HTMLSpanElement>(".line-clamp-2")!;
      expect(expandedLabel.scrollHeight).toBeGreaterThan(expandedLabel.clientHeight + 1);
      expect(expandedLabel.getBoundingClientRect().height).toBeLessThanOrEqual(40);
    } finally {
      useSharedSettings.setState({ themeMode: previousThemeMode });
    }
  });

  it("keeps short progress fully visible beside a long panel command", async () => {
    const page = await browserPage();
    await page.viewport(720, 700);
    const command = `node worker.mjs ${"--flag ".repeat(60)}`.trim();
    useAppStore.setState({
      runtimeBackgroundTasksByThread: {
        "thread-progress": [{ ...makeTask("progress", command), progress: "Server ready" }],
      },
    });
    render(
      <AppProvider>
        <div className="w-[340px] bg-[var(--background)] p-3 text-foreground">
          <ThreadBackgroundTasksDock threadId="thread-progress" placement="right" />
        </div>
      </AppProvider>,
    );
    const progress = screen.getByText("Server ready");
    expect(progress.scrollWidth).toBeLessThanOrEqual(progress.clientWidth);
    const commandText = screen.getByText(command);
    expect(commandText.scrollWidth).toBeGreaterThan(commandText.clientWidth);
    expect(commandText.clientWidth).toBeGreaterThan(40);
  });

  it("caps right-panel dock list height with a vertical scrollbar when many tasks run", async () => {
    const page = await browserPage();
    await page.viewport(1280, 900);

    const manyTasks = Array.from({ length: 20 }, (_, idx) =>
      makeTask(`task-${idx + 1}`, `node worker-${idx + 1}.mjs --watch --verbose`),
    );

    useAppStore.setState({
      runtimeBackgroundTasksByThread: { "thread-many": manyTasks },
    });

    render(
      <AppProvider>
        <div className="w-[340px] bg-[var(--background)] p-3 text-foreground">
          <ThreadBackgroundTasksDock threadId="thread-many" placement="right" />
        </div>
      </AppProvider>,
    );

    const section = screen.getByRole("region", { name: "Background tasks" });
    const list = section.querySelector<HTMLUListElement>("ul")!;
    expect(list.getBoundingClientRect().height).toBeLessThanOrEqual(490);
    expect(getComputedStyle(list).overflowY).toBe("auto");
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    list.scrollTop = 80;
    expect(list.scrollTop).toBeGreaterThan(0);
  });

  it("renders finished tasks with More/Older disclosures and bounded scroll in right placement", async () => {
    const page = await browserPage();
    await page.viewport(1280, 900);

    const finished = Array.from({ length: 14 }, (_, idx) =>
      makeFinishedTask(idx + 1, idx % 2 === 1 ? "stopped" : "completed"),
    );
    useThreadBackgroundTasksDockStore.setState({
      finishedByThread: { "thread-finished-layout": finished },
    });

    const previousThemeMode = useSharedSettings.getState().themeMode;
    useSharedSettings.setState({ themeMode: "dark" });

    try {
      render(
        <AppProvider>
          <div className="w-[340px] bg-[var(--background)] p-3 text-foreground">
            <ThreadBackgroundTasksDock threadId="thread-finished-layout" placement="right" />
          </div>
        </AppProvider>,
      );

      const region = screen.getByRole("region", { name: "Background tasks" });
      expect(region.textContent).toContain("14");
      expect(region.getAttribute("data-collapsed")).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "Expand background tasks" }));
      const moreButton = screen.getByRole("button", { name: "More, 10 tasks" });
      fireEvent.click(moreButton);
      expect(screen.getByText(/finished-worker-14\.mjs/)).toBeInTheDocument();

      const list = region.querySelector<HTMLUListElement>("ul")!;
      expect(list.getBoundingClientRect().height).toBeLessThanOrEqual(490);
      expect(getComputedStyle(list).overflowY).toBe("auto");
      expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);

      // When an active task runs, finished tasks move behind Older without breaking layout bounds.
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          "thread-finished-layout": [makeTask("active-1", "pnpm dev --port 3100")],
        },
      });
      const olderButton = await screen.findByRole("button", { name: "Older, 14 tasks" });
      expect(olderButton).toBeInTheDocument();
      fireEvent.click(olderButton);
      expect(screen.getByText(/finished-worker-1\.mjs/)).toBeInTheDocument();

      // Finishing the last active task auto-collapses the card back to its header.
      useAppStore.getState().applyRuntimeEvent("thread-finished-layout", {
        type: "background_tasks.changed",
        threadId: "thread-finished-layout",
        tasks: [],
      });
      await waitFor(() => {
        expect(region.getAttribute("data-collapsed")).toBe("true");
      });
    } finally {
      useSharedSettings.setState({ themeMode: previousThemeMode });
    }
  });
});
