import type { ReactNode } from "react";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { ModelOrderSection } from "./ModelOrderSection";

const fixture = vi.hoisted(() => {
  const claude = {
    kind: "claude",
    label: "Claude Code",
    installed: true,
    envKind: "posix",
    version: "1.2.3",
    capabilities: {},
  };
  const machine = {
    id: "local",
    ref: { host: "local" as const, env: { kind: "native" as const } },
    kind: "local" as const,
    label: "This computer",
    status: "online" as const,
  };
  const settings = {
    providerOrder: [] as string[],
    machineScopeModes: {
      providerOrder: "synced" as const,
      hiddenModels: "synced" as const,
      disabledAgents: "synced" as const,
    },
    machineSettings: {} as Record<string, { providerOrder?: string[] }>,
    setProviderOrder: () => undefined,
    setMachineScopeMode: () => undefined,
    setMachineProviderOrder: () => undefined,
    lockProviderOrderToMachine: () => undefined,
  };
  const entry = {
    installedVersion: "1.2.3" as string | undefined,
    environments: [] as { label: string; version: string | undefined }[],
    targetVersion: undefined as string | undefined,
    runtimeUpdate: {
      supported: true,
      updateAvailable: false,
      pending: false,
      runtimes: [
        {
          id: "cli",
          label: "CLI",
          installed: true,
          installedVersion: "1.2.3" as string | undefined,
          latestVersion: undefined as string | undefined,
          updateAvailable: false,
        },
        {
          id: "sdk",
          label: "SDK",
          installed: true,
          installedVersion: "1.1.0" as string | undefined,
          latestVersion: undefined as string | undefined,
          updateAvailable: false,
        },
      ],
    },
    updatePhase: undefined as "queued" | "updating" | "probing" | undefined,
  };
  return { claude, agents: [claude], machine, settings, entry, outdatedKinds: [] as string[] };
});

vi.mock("@/renderer/state/sharedSettingsStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/state/sharedSettingsStore")>()),
  useSharedSettings: (selector: (state: typeof fixture.settings) => unknown) =>
    selector(fixture.settings),
}));

vi.mock("@/renderer/state/machines", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/state/machines")>()),
  useMachines: () => [fixture.machine],
  useAgentsScopeMachines: () => [fixture.machine],
  useSelectedMachine: () => fixture.machine,
  machineIdForStatus: () => "local",
}));

vi.mock("@/renderer/hooks/useHostAgentStatuses", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/hooks/useHostAgentStatuses")>()),
  useHostAgentStatusPools: () => ({ windows: fixture.agents, wsl: [] }),
}));

vi.mock("@/renderer/components/providers/settings/agentManagementHost", () => ({
  LOCAL_AGENT_MANAGEMENT_HOST: { key: "local", isRemote: false },
  agentManagementHostForMachine: () => ({ connectionKey: undefined }),
}));

vi.mock("@/renderer/components/providers/settings/useProviderUpdates", () => ({
  useProviderUpdates: () => ({
    entryFor: () => fixture.entry,
    outdatedKinds: fixture.outdatedKinds,
    isChecking: false,
    isUpdatingAll: false,
    updateAllProgress: undefined,
    updateKind: () => undefined,
    updateAll: () => undefined,
  }),
}));

vi.mock("@dnd-kit/react", () => ({
  DragDropProvider: (props: { children?: ReactNode }) => <>{props.children}</>,
  PointerSensor: { configure: () => ({}) },
  KeyboardSensor: { configure: () => ({}) },
}));

vi.mock("@dnd-kit/react/sortable", () => ({
  isSortable: () => false,
  useSortable: () => ({ ref: () => undefined, handleRef: () => undefined, isDragging: false }),
}));

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-compact-layout");
  const [cli, sdk] = fixture.entry.runtimeUpdate.runtimes;
  if (cli) {
    cli.installedVersion = "1.2.3";
    cli.latestVersion = undefined;
    cli.updateAvailable = false;
  }
  if (sdk) {
    sdk.label = "SDK";
    sdk.installedVersion = "1.1.0";
    sdk.latestVersion = undefined;
    sdk.updateAvailable = false;
  }
  fixture.entry.runtimeUpdate.updateAvailable = false;
  fixture.outdatedKinds.length = 0;
  fixture.agents = [fixture.claude];
});

function Section(props: { width?: number }) {
  const section = <ModelOrderSection onOpenAgentSettings={() => undefined} />;
  if (props.width === undefined) return section;
  return <div style={{ width: props.width }}>{section}</div>;
}

function expectRuntimeLines(title: string, lines: string[]): HTMLElement {
  const ledger = screen.getByTitle(title);
  expect(
    Array.from(ledger.children).map((line) =>
      Array.from(line.children)
        .map((segment) => segment.textContent ?? "")
        .join(" "),
    ),
  ).toEqual(lines);
  expect(ledger).toBeVisible();
  return ledger;
}

function providerHeights() {
  const header = screen.getByText("Providers").parentElement;
  const row = screen
    .getByRole("button", { name: "Claude Code" })
    .closest<HTMLElement>(".content-surface-row");
  if (!header || !row) throw new Error("provider header or row missing");
  return {
    header: header.getBoundingClientRect().height,
    row: row.getBoundingClientRect().height,
  };
}

function expectNear(actual: number, expected: number) {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(0.5);
}

it("keeps the Providers header and provider row heights with the two-runtime ledger", () => {
  const view = renderWithI18n(<Section />);

  expect(screen.queryByRole("button", { name: /^Update/u })).toBeNull();
  expectRuntimeLines("CLI v1.2.3 · SDK v1.1.0", ["CLI v1.2.3", "SDK v1.1.0"]);
  const before = providerHeights();
  expectNear(before.header, 24);
  expectNear(before.row, 36);

  const [cli, sdk] = fixture.entry.runtimeUpdate.runtimes;
  if (!cli || !sdk) throw new Error("runtime fixture missing");
  cli.latestVersion = "1.3.0";
  cli.updateAvailable = true;
  sdk.latestVersion = "1.2.0";
  sdk.updateAvailable = true;
  fixture.entry.runtimeUpdate.updateAvailable = true;
  fixture.outdatedKinds.push("claude");
  view.rerender(<Section />);

  expect(screen.getByRole("button", { name: "Update Claude Code" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Update all (1)" })).toBeVisible();
  expectRuntimeLines("CLI v1.2.3 → v1.3.0 · SDK v1.1.0 → v1.2.0", [
    "CLI v1.2.3 → v1.3.0",
    "SDK v1.1.0 → v1.2.0",
  ]);
  const after = providerHeights();
  expect(after.header).toBe(before.header);
  expect(after.row).toBe(before.row);
  expectNear(after.header, 24);
  expectNear(after.row, 36);
});

it("grows the Providers header to the compact tap target without jumping", () => {
  document.documentElement.setAttribute("data-compact-layout", "");
  const view = renderWithI18n(<Section />);

  const before = providerHeights();
  expectNear(before.header, 44);

  const [cli, sdk] = fixture.entry.runtimeUpdate.runtimes;
  if (!cli || !sdk) throw new Error("runtime fixture missing");
  cli.latestVersion = "1.3.0";
  cli.updateAvailable = true;
  fixture.entry.runtimeUpdate.updateAvailable = true;
  fixture.outdatedKinds.push("claude");
  view.rerender(<Section />);

  expect(screen.getByRole("button", { name: "Update all (1)" })).toBeVisible();
  const after = providerHeights();
  expect(after.header).toBe(before.header);
  expectNear(after.header, 44);
});

it("keeps a long update target inside the ledger at a constrained row width", () => {
  const [cli, sdk] = fixture.entry.runtimeUpdate.runtimes;
  if (!cli || !sdk) throw new Error("runtime fixture missing");
  cli.installedVersion = "2026.11.13-eacade1a12bf";
  cli.latestVersion = "2026.12.03-9ab2c41";
  cli.updateAvailable = true;
  sdk.label = "Grok Build SDK";
  sdk.installedVersion = "2026.11.13-eacade1a12bf";
  sdk.latestVersion = "2026.12.03-9ab2c41";
  sdk.updateAvailable = true;
  fixture.entry.runtimeUpdate.updateAvailable = true;
  fixture.outdatedKinds.push("claude");

  renderWithI18n(<Section width={520} />);

  const ledger = expectRuntimeLines(
    "CLI v2026.11.13-eacade1a12bf → v2026.12.03-9ab2c41 · Grok Build SDK v2026.11.13-eacade1a12bf → v2026.12.03-9ab2c41",
    [
      "CLI v2026.11.13-eacade1a12bf → v2026.12.03-9ab2c41",
      "Grok Build SDK v2026.11.13-eacade1a12bf → v2026.12.03-9ab2c41",
    ],
  );
  const row = screen
    .getByRole("button", { name: "Claude Code" })
    .closest<HTMLElement>(".content-surface-row");
  if (!row) throw new Error("provider row missing");
  const rowRect = row.getBoundingClientRect();
  const ledgerRect = ledger.getBoundingClientRect();
  const updateRect = screen
    .getByRole("button", { name: "Update Claude Code" })
    .getBoundingClientRect();
  expectNear(rowRect.height, 36);
  expectNear(ledgerRect.height, 26);
  expect(ledgerRect.right).toBeLessThanOrEqual(rowRect.right + 0.5);
  expect(updateRect.right).toBeLessThanOrEqual(rowRect.right + 0.5);
  const currents = Array.from(ledger.children).map((line) => line.children[1]);
  expect(
    currents.some((current) => current !== undefined && current.scrollWidth > current.clientWidth),
  ).toBe(true);

  const targets = screen.getAllByText("→ v2026.12.03-9ab2c41");
  expect(targets).toHaveLength(2);
  for (const target of targets) {
    const rect = target.getBoundingClientRect();
    expect(rect.width).toBeGreaterThan(100);
    expect(rect.left).toBeGreaterThanOrEqual(ledgerRect.left - 0.5);
    expect(rect.right).toBeLessThanOrEqual(ledgerRect.right + 0.5);
    expect(rect.right).toBeLessThanOrEqual(rowRect.right);
  }
});

it("wraps header controls and preserves compact row touch heights at 360px", () => {
  document.documentElement.setAttribute("data-compact-layout", "");
  const [cli] = fixture.entry.runtimeUpdate.runtimes;
  if (!cli) throw new Error("runtime fixture missing");
  cli.latestVersion = "1.3.0";
  cli.updateAvailable = true;
  fixture.entry.runtimeUpdate.updateAvailable = true;
  fixture.outdatedKinds.push("claude");

  renderWithI18n(<Section width={360} />);

  const header = screen.getByText("Providers").parentElement;
  const row = screen
    .getByRole("button", { name: "Claude Code" })
    .closest<HTMLElement>(".content-surface-row");
  expect(header).not.toBeNull();
  expect(row).not.toBeNull();
  expect(header!.scrollWidth).toBeLessThanOrEqual(header!.clientWidth + 1);
  expect(row!.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  expect(screen.getByRole("button", { name: "Update all (1)" })).toBeVisible();
});

it("keeps Filter providers anchored left next to Providers when right-side controls appear", () => {
  fixture.agents = ["claude", "codex", "gemini", "opencode", "qoder", "pi"].map((kind) => ({
    ...fixture.claude,
    kind,
    label: kind.toUpperCase(),
  }));

  const view = renderWithI18n(<Section width={720} />);
  const providersRect = screen.getByText("Providers").getBoundingClientRect();
  const filterInput = screen.getByRole("searchbox", { name: "Filter providers" });
  const filterField = filterInput.closest("label")!;
  const beforeLeft = filterField.getBoundingClientRect().left;
  expect(beforeLeft).toBeGreaterThan(providersRect.right);
  expect(beforeLeft - providersRect.right).toBeLessThanOrEqual(20);

  fixture.outdatedKinds.push("claude");
  view.rerender(<Section width={720} />);

  expect(screen.getByRole("button", { name: "Update all (1)" })).toBeVisible();
  const afterLeft = screen
    .getByRole("searchbox", { name: "Filter providers" })
    .closest("label")!
    .getBoundingClientRect().left;
  expect(afterLeft - beforeLeft).toBe(0);
});
