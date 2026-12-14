import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "@/renderer/tailwind.css";
import type { Thread, ToolCallPayload } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useThreadGoalDockStore } from "@/renderer/state/threadGoalDockStore";
import { ThreadDocksPanel } from "./ThreadDocksPanel";

async function browserContext() {
  return (await import("vitest/browser")) as unknown as {
    page: {
      viewport: (w: number, h: number) => Promise<void>;
    };
    userEvent: {
      pointer: (
        actions: ReadonlyArray<{
          coords?: { x: number; y: number };
          keys?: string;
        }>,
      ) => Promise<void>;
    };
  };
}

async function browserPage() {
  return (await browserContext()).page;
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

const sampleImageSvg = (label: string, accent: string, bg: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="192" viewBox="0 0 320 192"><rect width="320" height="192" fill="${bg}"/><circle cx="96" cy="96" r="44" fill="${accent}" opacity="0.35"/><rect x="148" y="64" width="128" height="16" rx="4" fill="${accent}" opacity="0.75"/><rect x="148" y="92" width="96" height="10" rx="4" fill="${accent}" opacity="0.45"/><text x="148" y="132" fill="${accent}" font-family="sans-serif" font-size="14" font-weight="600">${label}</text></svg>`,
  )}`;

const sampleThread: Thread = {
  id: "thread-cards",
  projectId: "project-1",
  title: "Redesign thread info cards",
  agentKind: "codex",
  config: { model: "gpt-5.5" },
  status: "working",
  attention: "none",
  canResumeWithConfig: true,
  presentationMode: "gui",
  archived: false,
  done: false,
  starred: false,
  worktreePath: "/Users/dev/work/Poracode/.poracode/worktrees/poracode-calm-badger-499fc664",
  worktreeBranch: "poracode/calm-badger-499fc664",
  sessionRef: { providerSessionId: "magic-count", discoveredAt: "2026-11-20" },
  createdAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
};

beforeEach(() => {
  usePanelStore.setState({ threadDocksPanelOpen: true, rightPanelTab: "docks" });
  useThreadGoalDockStore.setState({ dismissedByThread: {} });
  useSharedSettings.setState({
    threadDocksPlacement: "right",
    threadDocksOrder: ["goal", "plan", "info", "context", "usage", "images", "files", "artifacts"],
  });
  useProviderUsageStore.getState().setSnapshots([
    {
      providerId: "codex",
      status: "ok",
      plan: "Pro",
      fetchedAt: Date.now(),
      windows: [
        { id: "session-5h", label: "Session", usedPercent: 24, resetsAt: Date.now() + 95 * 60_000 },
        {
          id: "weekly",
          label: "Weekly",
          usedPercent: 38,
          resetsAt: Date.now() + 38 * 60 * 60_000,
        },
      ],
    },
  ]);
  useAppStore.setState({
    projects: [
      {
        id: "project-1",
        name: "Pora.code",
        location: { kind: "posix", path: "/Users/dev/work/Poracode" },
        createdAt: "2026-11-20",
      },
    ],
    threads: [sampleThread],
    runtimeContextByThread: {
      "thread-cards": {
        usedTokens: 267_334,
        maxTokens: 1_000_000,
        breakdown: [
          { id: "input", label: "Input", tokens: 265_575 },
          { id: "output", label: "Output", tokens: 1_759 },
        ],
      },
    },
    runtimeItemIdsByThread: {
      "thread-cards": [
        "goal-1",
        "plan-1",
        "img-1",
        "img-2",
        "img-3",
        "vid-1",
        "file-1",
        "doc-1",
        "doc-2",
      ],
    },
    runtimeItemsByIdByThread: {
      "thread-cards": {
        "goal-1": {
          id: "goal-1",
          type: "goal",
          state: "completed",
          payload: {
            action: "set",
            objective:
              "Finalize thread info cards into Soft hairline surfaces with circular meters when collapsed and structured details when opened.",
            status: "active",
            timeUsedSeconds: 365,
            iterations: 2,
          },
          streams: {},
        },
        "plan-1": {
          id: "plan-1",
          type: "plan",
          state: "updated",
          payload: {
            steps: [
              { step: "Unify Soft hairline card chrome", status: "completed" },
              { step: "Add circular meters for collapsed cards", status: "in_progress" },
              { step: "Verify layout in Chromium", status: "pending" },
            ],
          },
          streams: {},
        },
        "img-1": {
          id: "img-1",
          type: "image_view",
          state: "completed",
          payload: {
            name: "imageGeneration",
            status: "success",
            result: { image: sampleImageSvg("Dark cards", "#a78bfa", "#1e1b2e") },
          },
          streams: {},
        },
        "img-2": {
          id: "img-2",
          type: "image_view",
          state: "completed",
          payload: {
            name: "imageGeneration",
            status: "success",
            result: { image: sampleImageSvg("Light theme", "#2563eb", "#e2e8f0") },
          },
          streams: {},
        },
        "img-3": {
          id: "img-3",
          type: "image_view",
          state: "completed",
          payload: {
            name: "imageGeneration",
            status: "success",
            result: { image: sampleImageSvg("Usage rings", "#34d399", "#132a23") },
          },
          streams: {},
        },
        "vid-1": {
          id: "vid-1",
          type: "user_message",
          state: "completed",
          payload: {
            content: [
              { kind: "file", path: "/tmp/demo.mp4", name: "demo.mp4", mimeType: "video/mp4" },
            ],
          },
          streams: {},
        },
        "file-1": {
          id: "file-1",
          type: "assistant_message",
          state: "completed",
          payload: {
            content: [{ kind: "text", text: "[Summary](output/summary.pdf)" }],
          },
          streams: {},
        },
        "doc-1": {
          id: "doc-1",
          type: "assistant_message",
          state: "completed",
          payload: {
            content: [
              { kind: "text", text: "[ThreadDocksPanel.tsx](src/renderer/ThreadDocksPanel.tsx)" },
            ],
          },
          streams: {},
        },
        "doc-2": {
          id: "doc-2",
          type: "assistant_message",
          state: "completed",
          payload: {
            content: [
              {
                kind: "text",
                text: "[ThreadDetailsDocks.tsx](src/renderer/ThreadDetailsDocks.tsx)",
              },
            ],
          },
          streams: {},
        },
      },
    },
    runtimeStructuralVersionByThread: { "thread-cards": 1 },
    runtimeBackgroundTasksByThread: {},
  });
});

afterEach(() => {
  cleanup();
});

async function assertDockHeaderAlignment(docks: Iterable<HTMLElement>) {
  const centerY = (rect: DOMRect) => (rect.top + rect.bottom) / 2;
  const iconLefts: number[] = [];
  const chevronRights: number[] = [];
  for (const dock of docks) {
    expect(dock.querySelector('button[aria-label^="Reorder "]')).toBeNull();
    const card = dock.querySelector<HTMLElement>('[data-placement="right"]')!;
    const headerRow = card.querySelector<HTMLElement>("div.h-9")!;
    const toggle = headerRow.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    const iconSlot = toggle.firstElementChild as HTMLElement;
    const titleEl = toggle.querySelector<HTMLElement>("span.font-semibold")!;
    const actions = headerRow.lastElementChild as HTMLElement;
    const chevron = actions.lastElementChild as HTMLElement;

    const cardRect = card.getBoundingClientRect();
    const headerMid = centerY(headerRow.getBoundingClientRect());
    expect(toggle).toHaveClass("cursor-grab");
    await waitFor(() => expect(toggle).toHaveAttribute("aria-roledescription", "draggable"));
    expect(iconSlot.getBoundingClientRect().left - cardRect.left).toBeGreaterThanOrEqual(11);
    expect(Math.abs(centerY(iconSlot.getBoundingClientRect()) - headerMid)).toBeLessThanOrEqual(1);
    expect(Math.abs(centerY(titleEl.getBoundingClientRect()) - headerMid)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(centerY(chevron.getBoundingClientRect()) - headerMid)).toBeLessThanOrEqual(1);

    // Native header button has no HeroUI press-scale click effect.
    expect(toggle.classList.contains("button")).toBe(false);
    expect(getComputedStyle(toggle).transform).toBe("none");
    // Collapse action button is not nested inside an extra interactive Tooltip trigger.
    expect(chevron.closest('[role="button"]')).toBeNull();

    iconLefts.push(iconSlot.getBoundingClientRect().left);
    chevronRights.push(chevron.getBoundingClientRect().right);
  }
  for (const left of iconLefts) {
    expect(Math.abs(left - iconLefts[0]!)).toBeLessThanOrEqual(0.5);
  }
  for (const right of chevronRights) {
    expect(Math.abs(right - chevronRights[0]!)).toBeLessThanOrEqual(0.5);
  }
}

describe("ThreadDocksPanel cards", () => {
  it.each(["dark", "light"] as const)(
    "renders distinct Soft hairline cards with draggable header titles and circular meters in %s mode",
    async (themeMode) => {
      const page = await browserPage();
      await page.viewport(360, 1080);
      const previousThemeMode = useSharedSettings.getState().themeMode;
      useSharedSettings.setState({ themeMode });
      try {
        const { container } = render(
          <AppProvider>
            <div style={{ width: 340, height: 1060 }}>
              <ThreadDocksPanel threadId="thread-cards" />
            </div>
          </AppProvider>,
        );

        expect(document.documentElement.getAttribute("data-theme")).toBe(themeMode);
        const cards = [...container.querySelectorAll<HTMLElement>('[data-placement="right"]')];
        expect(cards.length).toBe(8);
        const filesRegion = screen.getByRole("region", { name: "Files" });
        const artifactsRegion = screen.getByRole("region", { name: "Artifacts" });
        const mediaRegion = screen.getByRole("region", { name: "Media" });
        expect(within(filesRegion).getByText("summary.pdf")).toBeVisible();
        expect(within(artifactsRegion).getByText("ThreadDocksPanel.tsx")).toBeVisible();

        // Compact/media body padding overrides must apply in CSS without being shadowed.
        const filesBody = filesRegion.querySelector<HTMLElement>(
          "[data-files-dock] > div.border-t",
        )!;
        const mediaBody = mediaRegion.querySelector<HTMLElement>(
          "[data-images-dock] > div.border-t",
        )!;
        expect(getComputedStyle(filesBody).paddingLeft).toBe("6px");
        expect(getComputedStyle(filesBody).paddingTop).toBe("8px");
        expect(getComputedStyle(mediaBody).paddingLeft).toBe("10px");
        expect(getComputedStyle(mediaBody).paddingTop).toBe("10px");

        // The media strip bleeds to both card edges (no side gap clips scrolled
        // tiles) while the first tile keeps the body's resting inset.
        const mediaStrip = within(mediaRegion).getByRole("list", { name: "Thread media" });
        const mediaBodyRect = mediaBody.getBoundingClientRect();
        const mediaStripRect = mediaStrip.getBoundingClientRect();
        expect(mediaStripRect.left).toBe(mediaBodyRect.left);
        expect(mediaStripRect.right).toBe(mediaBodyRect.right);
        expect(mediaStrip.clientWidth).toBe(mediaBody.clientWidth);
        const firstTile = within(mediaStrip).getAllByRole("listitem")[0]!;
        expect(firstTile.getBoundingClientRect().left - mediaBodyRect.left).toBe(10);

        // Active goal icon inherits the theme foreground (not hardcoded white in light mode).
        const goalTarget = container.querySelector<SVGElement>(".poracode-goal-active-icon svg")!;
        expect(getComputedStyle(goalTarget).color).toBe(
          getComputedStyle(screen.getByText("Goal")).color,
        );

        for (const card of cards) {
          const computed = getComputedStyle(card);
          expect(computed.borderRadius).toBe("8px");
          expect(computed.borderTopWidth).toBe("1px");
          expect(computed.boxShadow).toBe("none");
        }
        for (let i = 1; i < cards.length; i++) {
          const prevRect = cards[i - 1]!.getBoundingClientRect();
          const curRect = cards[i]!.getBoundingClientRect();
          expect(curRect.top - prevRect.bottom).toBeGreaterThanOrEqual(7);
        }

        // Header icons and chevrons share exact vertical centering and columns without grip handles.
        await assertDockHeaderAlignment(
          container.querySelectorAll<HTMLElement>("[data-dock-kind]"),
        );

        // Both collapsed cards display rings with the same visible diameter.
        const contextCard = screen.getByRole("region", { name: "Context window" });
        const usageCard = screen.getByRole("region", { name: "Agent usage" });
        const contextTrack = contextCard.querySelector<SVGCircleElement>(
          "[data-context-ring] circle",
        )!;
        const usageTracks = usageCard.querySelectorAll<SVGCircleElement>('svg[width="18"] circle');
        expect(usageTracks.length).toBeGreaterThanOrEqual(4);
        const strokeWidth = (track: SVGCircleElement) =>
          parseFloat(getComputedStyle(track).strokeWidth) * track.getScreenCTM()!.a;
        const outerDiameter = (track: SVGCircleElement) =>
          track.getBoundingClientRect().width + strokeWidth(track);
        expect(outerDiameter(contextTrack)).toBeCloseTo(outerDiameter(usageTracks[0]!), 1);
        expect(strokeWidth(contextTrack)).toBeCloseTo(strokeWidth(usageTracks[0]!), 1);

        // Expanding Thread info, Context window, and Usage adds a hairline body divider.
        fireEvent.click(screen.getByRole("button", { name: "Thread info" }));
        fireEvent.click(screen.getByRole("button", { name: "Context window" }));
        fireEvent.click(screen.getByRole("button", { name: "Usage" }));
        expect(screen.getByText("magic-count")).toBeVisible();
        expect(screen.getByText("267K used")).toBeVisible();
        expect(screen.getByText("Pro")).toBeVisible();
      } finally {
        useSharedSettings.setState({ themeMode: previousThemeMode });
      }
    },
  );

  it.each(["dark", "light"] as const)(
    "gives Crossagents its own draggable header and aligns header icons and chevrons with Subagents, Thread info, Context window, and Usage in %s mode",
    async (themeMode) => {
      const page = await browserPage();
      await page.viewport(360, 1080);
      const previousThemeMode = useSharedSettings.getState().themeMode;
      const items: Record<string, RuntimeChatItem> = {};
      const ids: string[] = [];
      for (let i = 1; i <= 4; i += 1) {
        const id = `sub-${i}`;
        ids.push(id);
        items[id] = {
          id,
          type: "tool_call",
          state: "completed",
          payload: {
            name: "Task",
            status: "success",
            isSubAgent: true,
            args: { description: `Subagent task ${i}`, subagent_type: "Explore" },
          } satisfies ToolCallPayload,
          streams: {},
        };
      }
      for (let i = 1; i <= 13; i += 1) {
        const id = `cross-${i}`;
        ids.push(id);
        items[id] = {
          id,
          type: "tool_call",
          state: "completed",
          payload: {
            name: "Codex · GPT-5.5",
            status: "success",
            isSubAgent: true,
            isCrossagent: true,
            args: { description: `Crossagent task ${i}` },
          } satisfies ToolCallPayload,
          streams: {},
        };
      }
      useAppStore.setState({
        runtimeItemIdsByThread: { "thread-cards": ids },
        runtimeItemsByIdByThread: { "thread-cards": items },
        runtimeStructuralVersionByThread: { "thread-cards": 2 },
      });
      useSharedSettings.setState({
        themeMode,
        threadDocksPlacement: "right",
        threadDocksOrder: ["agents", "crossagents", "info", "context", "usage"],
      });
      try {
        const { container } = render(
          <AppProvider>
            <div style={{ width: 340, height: 1060 }}>
              <ThreadDocksPanel threadId="thread-cards" />
            </div>
          </AppProvider>,
        );

        const docks = [...container.querySelectorAll<HTMLElement>("[data-dock-kind]")];
        expect(docks.map((dock) => dock.getAttribute("data-dock-kind"))).toEqual([
          "agents",
          "crossagents",
          "info",
          "context",
          "usage",
        ]);
        expect(
          within(container.querySelector<HTMLElement>('[data-dock-kind="agents"]')!).getByRole(
            "button",
            { name: "Subagents" },
          ),
        ).toHaveClass("cursor-grab");
        expect(
          within(container.querySelector<HTMLElement>('[data-dock-kind="crossagents"]')!).getByRole(
            "button",
            { name: "Crossagents" },
          ),
        ).toHaveClass("cursor-grab");

        await assertDockHeaderAlignment(docks);
      } finally {
        useSharedSettings.setState({ themeMode: previousThemeMode });
      }
    },
  );

  it("reorders dock cards by dragging icon and title without toggling collapse, while clicks still toggle", async () => {
    const { page, userEvent } = await browserContext();
    await page.viewport(360, 760);
    useSharedSettings.setState({
      themeMode: "dark",
      threadDocksPlacement: "right",
      threadDocksOrder: ["info", "context", "usage"],
    });

    const { container } = render(
      <AppProvider>
        <div style={{ width: 340, height: 700 }}>
          <ThreadDocksPanel threadId="thread-cards" />
        </div>
      </AppProvider>,
    );

    const dockKinds = () =>
      [...container.querySelectorAll<HTMLElement>("[data-dock-kind]")].map((el) =>
        el.getAttribute("data-dock-kind"),
      );
    expect(dockKinds()).toEqual([
      "info",
      "context",
      "usage",
      "goal",
      "plan",
      "images",
      "files",
      "artifacts",
    ]);

    const infoCard = container.querySelector<HTMLElement>('[data-dock-kind="info"]')!;
    const contextHeader = screen.getByRole("button", { name: "Context window" });
    await waitFor(() => expect(contextHeader).toHaveAttribute("aria-roledescription", "draggable"));

    const fromRect = contextHeader.getBoundingClientRect();
    const toRect = infoCard.getBoundingClientRect();
    const startX = fromRect.left + 12;
    const startY = fromRect.top + fromRect.height / 2;
    const targetX = toRect.left + toRect.width / 2;
    const targetY = toRect.top + 8;

    await userEvent.pointer([
      { coords: { x: startX, y: startY } },
      { coords: { x: startX, y: startY }, keys: "[MouseLeft>]" },
      { coords: { x: startX, y: startY - 8 } },
    ]);
    await nextAnimationFrame();
    await nextAnimationFrame();

    await userEvent.pointer([
      { coords: { x: targetX, y: (startY + targetY) / 2 } },
      { coords: { x: targetX, y: targetY } },
    ]);
    await nextAnimationFrame();
    await nextAnimationFrame();

    await userEvent.pointer([{ coords: { x: targetX, y: targetY }, keys: "[/MouseLeft]" }]);
    await nextAnimationFrame();

    await waitFor(() => {
      expect(dockKinds()).toEqual([
        "context",
        "info",
        "usage",
        "goal",
        "plan",
        "images",
        "files",
        "artifacts",
      ]);
    });
    // Dragging via icon/title must not expand the collapsed Context window card.
    expect(screen.getByRole("button", { name: "Context window" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    // Plain click on the title expands it.
    const titleRect = screen.getByText("Context window").getBoundingClientRect();
    await userEvent.pointer([
      {
        coords: {
          x: titleRect.left + titleRect.width / 2,
          y: titleRect.top + titleRect.height / 2,
        },
        keys: "[MouseLeft]",
      },
    ]);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Context window" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      expect(screen.getByText("267K used")).toBeVisible();
    });
  });
});
