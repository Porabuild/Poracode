import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentCapabilitySchema, type AgentStatus } from "@/shared/contracts";
import { resetAdaptiveLayoutForTest } from "@/renderer/adaptiveLayout";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";

const baseCapabilities = agentCapabilitySchema.parse({});

function makeStatus(kind: AgentStatus["kind"], input: Partial<AgentStatus> = {}): AgentStatus {
  return {
    kind,
    label: kind,
    installed: true,
    authState: "authenticated",
    capabilities: baseCapabilities,
    ...input,
  };
}

const orderedState = vi.hoisted(() => ({
  activeAgents: [] as AgentStatus[],
  disabledAgents: [] as AgentStatus[],
  attentionKinds: new Set<string>(),
}));

vi.mock("../../machineScope/useMachineProviders", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../machineScope/useMachineProviders")>();
  return {
    ...actual,
    useMachineOrderedProviders: () => {
      const orderedAgents = [...orderedState.activeAgents, ...orderedState.disabledAgents];
      return {
        byKind: new Map(orderedAgents.map((agent) => [agent.kind, agent])),
        orderedAgents,
        activeAgents: orderedState.activeAgents,
        disabledAgents: orderedState.disabledAgents,
        attentionKinds: orderedState.attentionKinds,
      };
    },
  };
});

vi.mock("@/renderer/components/providers/ProviderIcon", () => ({
  ProviderIcon: (props: { kind: string }) => <span data-testid={`icon-${props.kind}`} />,
}));

import { AgentBreadcrumbBar } from "./AgentBreadcrumbBar";

function stubCompactLayout() {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      media: query,
      matches: query === "(max-width: 767px)",
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    })),
  );
}

describe("AgentBreadcrumbBar", () => {
  beforeEach(() => {
    orderedState.activeAgents = [
      makeStatus("claude", { label: "Claude Code" }),
      makeStatus("claude:zai", { label: "Claude Z.AI" }),
      makeStatus("codex", { label: "Codex" }),
    ];
    orderedState.disabledAgents = [makeStatus("qoder", { label: "Qoder" })];
    orderedState.attentionKinds = new Set(["codex"]);
    HTMLElement.prototype.scrollIntoView = () => undefined;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetAdaptiveLayoutForTest();
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  it("opens a searchable switcher with desktop autofocus, keyboard navigation, and active markers", async () => {
    const onSelectAgent = vi.fn<(kind: string) => void>();
    const onBackToAgents = vi.fn<() => void>();

    render(
      <AgentBreadcrumbBar
        agentKind="claude"
        agentLabel="Claude Code"
        onBackToAgents={onBackToAgents}
        onSelectAgent={onSelectAgent}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Switch agent" });
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "Switch agent" });
    const searchInput = within(dialog).getByRole("textbox", { name: "Filter agents" });
    await waitFor(() => expect(searchInput).toHaveFocus());

    const currentOption = within(dialog).getByRole("button", { name: /Claude Code/ });
    expect(currentOption).toHaveAttribute("aria-current", "page");
    expect(within(dialog).getByText("Disabled")).toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: "zzzz" } });
    expect(within(dialog).getByText("No matching agents.")).toBeInTheDocument();

    // First Escape clears a non-empty filter instead of closing or bubbling to back navigation.
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(searchInput).toHaveValue("");
    expect(onBackToAgents).not.toHaveBeenCalled();

    fireEvent.change(searchInput, { target: { value: "codex" } });
    fireEvent.keyDown(searchInput, { key: "ArrowDown" });
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(onSelectAgent).toHaveBeenCalledWith("codex");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Switch agent" })).toBeNull());
  });

  it("shows the icon on the provider crumb and only the name on the profile crumb", () => {
    render(
      <AgentBreadcrumbBar
        agentKind="claude:zai"
        agentLabel="Claude Z.AI"
        onBackToAgents={() => undefined}
        onSelectAgent={() => undefined}
      />,
    );

    const provider = screen.getByRole("button", { name: "Claude Code" });
    expect(within(provider).getByTestId("icon-claude")).toBeInTheDocument();
    const profile = screen.getByRole("button", { name: "Switch agent" });
    expect(within(profile).queryByTestId(/^icon-/u)).toBeNull();
  });

  it("hides the back link and skips search autofocus in compact layout", async () => {
    stubCompactLayout();
    render(
      <AgentBreadcrumbBar
        agentKind="claude"
        agentLabel="Claude Code"
        onBackToAgents={() => undefined}
        onSelectAgent={() => undefined}
      />,
    );

    expect(screen.queryByRole("button", { name: "Agents" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Switch agent" }));
    const dialog = await screen.findByRole("dialog", { name: "Switch agent" });
    const searchInput = within(dialog).getByRole("textbox", { name: "Filter agents" });
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(searchInput).not.toHaveFocus();
  });
});
