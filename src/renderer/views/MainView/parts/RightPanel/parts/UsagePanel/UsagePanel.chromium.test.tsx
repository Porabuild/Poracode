import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import "@/renderer/components/providers/grok";
import "@/renderer/components/providers/codex";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { applyAppTheme } from "@/renderer/theme/applyAppTheme";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useUsageLoginStateStore } from "@/renderer/state/usageLoginStateStore";
import { useUsageScopeStore } from "@/renderer/state/usageScopeStore";
import { usageProvidersForAgentInstances } from "@/renderer/components/providers/usageProviders";
import { UsagePanel } from "./UsagePanel";

vi.mock("@/renderer/adaptiveLayout", () => ({
  isCompactLayoutViewport: () => false,
  useCompactLayout: () => false,
}));

vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => false,
  readBridge: () => ({
    getProviderUsage: () =>
      Promise.resolve({
        snapshots: Object.values(useProviderUsageStore.getState().snapshots),
        fromCache: true,
      }),
    refreshProviderUsage: () =>
      Promise.resolve({
        snapshots: Object.values(useProviderUsageStore.getState().snapshots),
        fromCache: false,
      }),
    getUsageLoginState: () => Promise.resolve({ stored: {} }),
  }),
}));

async function browserContext() {
  return (await import("vitest/browser")) as unknown as {
    page: { viewport: (w: number, h: number) => Promise<void> };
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

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function dragCardByHeader(
  userEvent: Awaited<ReturnType<typeof browserContext>>["userEvent"],
  headerButton: HTMLElement,
  targetCard: HTMLElement,
) {
  const fromRect = headerButton.getBoundingClientRect();
  const toRect = targetCard.getBoundingClientRect();
  const startX = fromRect.left + 12;
  const startY = fromRect.top + fromRect.height / 2;
  const targetX = toRect.left + toRect.width / 2;
  const targetY = toRect.top > fromRect.top ? toRect.bottom - 12 : toRect.top + 12;
  const activationStep = toRect.top > fromRect.top ? 8 : -8;

  await userEvent.pointer([
    { coords: { x: startX, y: startY } },
    { coords: { x: startX, y: startY }, keys: "[MouseLeft>]" },
    { coords: { x: startX, y: startY + activationStep } },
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
}

function headerButtonForCard(container: HTMLElement, providerId: string): HTMLButtonElement {
  const card = container.querySelector<HTMLElement>(`[data-usage-provider-id="${providerId}"]`)!;
  const button = card.querySelector<HTMLButtonElement>("button[aria-expanded]");
  if (!button) throw new Error(`Header button missing for ${providerId}`);
  return button;
}

function renderedCardIds(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>("[data-usage-provider-id]")].map(
    (element) => element.dataset.usageProviderId!,
  );
}

describe("UsagePanel Grok Build cards and drag-and-drop", () => {
  beforeEach(() => {
    const html = document.documentElement;
    html.setAttribute("data-theme", "dark");
    applyAppTheme(html, "dark", "default");

    useRemoteServersStore.setState({ servers: [], runtime: {} });
    useUsageLoginStateStore.setState({ stored: {} });
    useUsageScopeStore.setState({
      desktopId: null,
      refreshVersion: 0,
      preferredProviderId: null,
      revealRequest: null,
    });

    const agentInstances = {
      work: {
        id: "work",
        driver: "grok" as const,
        displayName: "work",
        environment: { CURSOR_API_KEY: { value: "lc-redacted", sensitive: true } },
      },
      "codex-work": {
        id: "codex-work",
        driver: "codex" as const,
        displayName: "Work",
        config: { homeDir: "~/.poracode/codex-profiles/work" },
      },
    };
    const snapshots = {
      grok: {
        providerId: "grok",
        status: "ok" as const,
        plan: "Grok Build Team",
        fetchedAt: Date.now(),
        windows: [
          {
            id: "cursor-auto",
            label: "Grok Build Models",
            usedPercent: 29,
            used: 304.92,
            currency: "USD",
            resetsAt: Date.now() + 22 * 86_400_000,
          },
          {
            id: "cursor-api",
            label: "API",
            usedPercent: 16,
            used: 31.06,
            currency: "USD",
            resetsAt: Date.now() + 22 * 86_400_000,
          },
          {
            id: "extra-usage",
            label: "On-demand",
            usedPercent: 0,
            used: 0,
            limit: 1050,
            unit: "usd" as const,
            currency: "USD",
            resetsAt: Date.now() + 22 * 86_400_000,
          },
        ],
      },
      "grok:work": {
        providerId: "grok:work",
        status: "ok" as const,
        plan: "Grok Build Team",
        fetchedAt: Date.now(),
        windows: [
          {
            id: "cursor-auto",
            label: "Grok Build Models",
            usedPercent: 12,
            used: 48.1,
            currency: "USD",
            resetsAt: Date.now() + 14 * 86_400_000,
          },
        ],
      },
      "codex:codex-work": {
        providerId: "codex:codex-work",
        status: "ok" as const,
        plan: "ChatGPT Team",
        fetchedAt: Date.now(),
        windows: [{ id: "weekly", label: "Weekly", usedPercent: 14 }],
      },
    };

    useProviderUsageStore.setState({ snapshots });
    const visibleIds = new Set(["grok", "grok:work", "codex:codex-work"]);
    const disabledProviders = usageProvidersForAgentInstances(agentInstances)
      .map((provider) => provider.id)
      .filter((id) => !visibleIds.has(id));

    useSharedSettings.setState((state) => ({
      agentInstances,
      usage: {
        ...state.usage,
        providerOrder: ["grok", "grok:work", "codex:codex-work"],
        collapsedProviders: [],
        disabledProviders,
        showEstimatedCost: true,
      },
    }));
  });

  afterEach(() => {
    cleanup();
    applyAppTheme(document.documentElement, "dark", "default");
  });

  it("renders flat deduplicated Grok Build cards without grip handles, drags via icon and title, and keeps drag-and-drop working across hide/show", async () => {
    const { page, userEvent } = await browserContext();
    await page.viewport(420, 760);

    const view = render(
      <div className="h-[680px] w-[360px]">
        <UsagePanel visible />
      </div>,
    );

    await waitFor(() => {
      expect(renderedCardIds(view.container)).toEqual(["grok", "grok:work", "codex:codex-work"]);
    });

    expect(view.container.querySelectorAll("h3")).toHaveLength(0);
    expect(screen.getByText("Grok Build")).toBeVisible();
    expect(screen.getByText("Grok Build work")).toBeVisible();
    expect(screen.getByText("Codex Work")).toBeVisible();
    expect(screen.getAllByText("Grok Build Team")).toHaveLength(2);
    expect(screen.queryByText(/\b(SDK|CLI|ACP|Windows)\b/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Reorder / })).toBeNull();

    const headerButtons = [
      headerButtonForCard(view.container, "grok"),
      headerButtonForCard(view.container, "grok:work"),
      headerButtonForCard(view.container, "codex:codex-work"),
    ];
    for (const button of headerButtons) {
      expect(button).toBeVisible();
      expect(button).toBeEnabled();
      expect(button).toHaveClass("cursor-grab");
      expect(button).toHaveAttribute("aria-roledescription", "draggable");
    }

    for (const id of ["grok:work", "codex:codex-work"]) {
      const card = view.container.querySelector<HTMLElement>(`[data-usage-provider-id="${id}"]`)!;
      expect(within(card).getByText("W")).toBeVisible();
    }

    const codexCard = view.container.querySelector<HTMLElement>(
      '[data-usage-provider-id="codex:codex-work"]',
    )!;
    await dragCardByHeader(userEvent, headerButtons[0]!, codexCard);

    await waitFor(() => {
      expect(useSharedSettings.getState().usage.providerOrder.slice(0, 3)).toEqual([
        "grok:work",
        "codex:codex-work",
        "grok",
      ]);
      expect(renderedCardIds(view.container)).toEqual(["grok:work", "codex:codex-work", "grok"]);
    });
    // Dragging via the header must not toggle collapse.
    expect(headerButtonForCard(view.container, "grok")).toHaveAttribute("aria-expanded", "true");

    // Plain click on the title still collapses and expands the card.
    const grokTitleRect = screen.getByText("Grok Build").getBoundingClientRect();
    await userEvent.pointer([
      {
        coords: {
          x: grokTitleRect.left + grokTitleRect.width / 2,
          y: grokTitleRect.top + grokTitleRect.height / 2,
        },
        keys: "[MouseLeft]",
      },
    ]);
    await waitFor(() => {
      expect(headerButtonForCard(view.container, "grok")).toHaveAttribute("aria-expanded", "false");
    });
    await userEvent.pointer([
      {
        coords: {
          x: grokTitleRect.left + grokTitleRect.width / 2,
          y: grokTitleRect.top + grokTitleRect.height / 2,
        },
        keys: "[MouseLeft]",
      },
    ]);
    await waitFor(() => {
      expect(headerButtonForCard(view.container, "grok")).toHaveAttribute("aria-expanded", "true");
    });

    // Hide past PanelActivity's 120ms exit timeout so <Activity mode="hidden"> runs, then reopen.
    view.rerender(
      <div className="h-[680px] w-[360px]">
        <UsagePanel visible={false} />
      </div>,
    );
    await waitFor(() => {
      expect(headerButtonForCard(view.container, "codex:codex-work")).not.toBeVisible();
    });

    view.rerender(
      <div className="h-[680px] w-[360px]">
        <UsagePanel visible />
      </div>,
    );
    await waitFor(() => {
      expect(headerButtonForCard(view.container, "codex:codex-work")).toBeVisible();
    });
    await nextAnimationFrame();

    const secondHeader = headerButtonForCard(view.container, "codex:codex-work");
    const topCard = view.container.querySelector<HTMLElement>(
      '[data-usage-provider-id="grok:work"]',
    )!;
    await dragCardByHeader(userEvent, secondHeader, topCard);

    await waitFor(() => {
      expect(useSharedSettings.getState().usage.providerOrder.slice(0, 3)).toEqual([
        "codex:codex-work",
        "grok:work",
        "grok",
      ]);
      expect(renderedCardIds(view.container)).toEqual(["codex:codex-work", "grok:work", "grok"]);
    });
  });
});
