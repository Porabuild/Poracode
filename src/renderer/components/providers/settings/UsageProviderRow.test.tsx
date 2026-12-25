import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { useUsageLoginStateStore } from "@/renderer/state/usageLoginStateStore";
import { UsageProviderRow } from "./UsageProviderRow";

vi.mock("@/renderer/bridge", () => ({ isRemoteSession: () => false, readBridge: () => ({}) }));

const HEALTHY_CLI_ROW = {
  providerId: "muse",
  status: "ok" as const,
  fetchedAt: 1,
  plan: "Muse Code Power Usage",
  windows: [
    { id: "session-5h" as const, label: "Session (5h)", usedPercent: 2, unit: "percent" as const },
  ],
};

beforeEach(() => {
  useProviderUsageStore.setState({ snapshots: {} });
  useUsageLoginStateStore.setState({ stored: {} });
});

describe("optional billed-spend actions", () => {
  it("labels the unlinked action for billed spend while CLI meters are healthy", () => {
    useProviderUsageStore.getState().mergeSnapshot(HEALTHY_CLI_ROW);
    render(<UsageProviderRow id="muse" label="Muse Code" />);
    expect(
      screen.getByRole("button", { name: "Sign in to show billed spend" }),
    ).toBeInTheDocument();
  });

  it("labels disconnect for billed spend once a session is linked and billing is shown", () => {
    useUsageLoginStateStore.getState().setStored("muse", true);
    useProviderUsageStore.getState().mergeSnapshot({
      ...HEALTHY_CLI_ROW,
      cost: { currency: "USD", amount: 1.42, period: "30d", estimated: false },
    });
    render(<UsageProviderRow id="muse" label="Muse Code" />);
    // The sign-in affordance is gone, but the remaining action must still speak
    // about billed spend rather than a generic provider sign-out.
    expect(
      screen.queryByRole("button", { name: "Sign in to show billed spend" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Disconnect billed spend" })).toBeInTheDocument();
  });

  it("keeps the generic sign-out wording for providers without optional browser details", () => {
    useUsageLoginStateStore.getState().setStored("grok", true);
    useProviderUsageStore.getState().mergeSnapshot({
      ...HEALTHY_CLI_ROW,
      providerId: "grok",
      windows: [{ id: "monthly", label: "Monthly", usedPercent: 3, unit: "percent" }],
    });
    // `grok` has a primary browser session, not an optional billed-spend link.
    render(<UsageProviderRow id="grok" label="Grok" />);
    expect(screen.getByRole("button", { name: "Sign out Grok" })).toBeInTheDocument();
  });

  it("uses the 5m global default for Antigravity while keeping Muse at 15m", () => {
    render(
      <>
        <UsageProviderRow id="antigravity" label="Antigravity" />
        <UsageProviderRow id="muse" label="Muse Code" />
      </>,
    );
    expect(
      screen.getByRole("textbox", { name: "Antigravity auto-refresh interval in minutes" }),
    ).toHaveAttribute("placeholder", "5");
    expect(
      screen.getByRole("textbox", { name: "Muse Code auto-refresh interval in minutes" }),
    ).toHaveAttribute("placeholder", "15");
  });
});
