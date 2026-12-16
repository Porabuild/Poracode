import { cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import "@/renderer/tailwind.css";
import type { AgentCapability } from "@/shared/contracts";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import type { CrewRosterModel } from "./crewComposerModel";
import type { CrewHelperOptions } from "./crewHelperOptions";
import type { CrewMemberSelection, CrewRole, SavedCrew } from "@/shared/crew";
import { CrewMemberRow } from "./CrewMemberRow";
import { AddCrewRoleMenu } from "./AddCrewRoleMenu";

/** The width the crew editor gives a member row on a 390px phone. */
const ROW_WIDTH = 324;
const LONG_MODEL = "a-model-name-long-enough-to-truncate-on-a-phone-line-0001";
const PLAIN_MODEL = "plain-0002";

const agent = {
  modes: ["agent"],
  approvalPolicies: [],
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: true,
  liveInputMode: "server",
  presentationMode: "gui",
  presentationModes: ["gui"],
  mcpScope: { gui: "launch", terminal: "none" },
  settingDefs: [],
} satisfies Partial<AgentCapability>;

const reasoned: AgentCapability = {
  ...agent,
  models: [{ id: LONG_MODEL, label: "Long model" }],
  efforts: ["low", "high"],
  modelEfforts: { [LONG_MODEL]: ["low", "high"] },
  fastModels: [LONG_MODEL],
};
/** No reasoning levels: a member on it shows no reasoning label. */
const plain: AgentCapability = {
  ...agent,
  models: [{ id: PLAIN_MODEL, label: "Plain model" }],
  efforts: [],
  modelEfforts: {},
  fastModels: [],
};
const selection: CrewMemberSelection = {
  agentKind: "codex",
  model: LONG_MODEL,
  effort: "high",
  fast: false,
};
const role: CrewRole = {
  id: "builder",
  label: "Builder",
  brief: "Implements changes and runs tests",
  selection: { ...selection, effort: "low" },
};
const scout: CrewRole = {
  id: "scout",
  label: "Scout",
  brief: "Explores code and docs",
  selection: { agentKind: "pi", model: PLAIN_MODEL, fast: false },
};
const savedCrew: SavedCrew = {
  id: "crew-compact",
  name: "Compact crew",
  lead: selection,
  roles: [role, scout],
  policy: "crew-only",
  updatedAt: 1,
};
const helperOptions: CrewHelperOptions = {
  providers: [
    { kind: "codex", label: "Codex", capabilities: reasoned },
    { kind: "pi", label: "Pi", capabilities: plain },
  ],
  ranked: [],
  modelLabelOf: (member) => member.model,
  selectionFor: (agentKind, model) => ({ agentKind, model, effort: "low" }),
  defaultSelectionFor: () => ({ agentKind: "codex", model: LONG_MODEL, effort: "low" }),
};
const model: CrewRosterModel = {
  binding: {
    version: 1,
    crewId: savedCrew.id,
    name: savedCrew.name,
    policy: savedCrew.policy,
    roles: [role, scout],
  },
  lead: selection,
  savedCrew,
  helperOptions,
  roleTemplates: [
    {
      id: "builder",
      label: "Builder",
      brief: "Implements changes and runs tests",
      tone: "builder",
    },
    { id: "scout", label: "Scout", brief: "Explores code and docs", tone: "scout" },
  ],
  leadProviders: helperOptions.providers,
  defaultHelper: { agentKind: "codex", model: LONG_MODEL, effort: "low" },
  summary: "",
  isDraft: true,
  isDisabled: false,
  onBindingChange: () => {},
  onLeadChange: () => {},
  onSaveToCrew: () => {},
  onSaveAsNewCrew: () => {},
};

function noop() {}

function Rows() {
  return (
    <div style={{ width: ROW_WIDTH, padding: "0 6px" }}>
      <CrewMemberRow
        model={model}
        selection={selection}
        isLead
        isEdited={false}
        isEditing={false}
        onEditToggle={noop}
        onSelectionChange={noop}
        onRoleChange={noop}
        onRemoveRole={noop}
      />
      <CrewMemberRow
        model={model}
        role={role}
        selection={role.selection}
        isLead={false}
        isEdited={false}
        isEditing={false}
        onEditToggle={noop}
        onSelectionChange={noop}
        onRoleChange={noop}
        onRemoveRole={noop}
      />
      <CrewMemberRow
        model={model}
        role={scout}
        selection={scout.selection}
        isLead={false}
        isEdited={false}
        isEditing={false}
        onEditToggle={noop}
        onSelectionChange={noop}
        onRoleChange={noop}
        onRemoveRole={noop}
      />
    </div>
  );
}

afterEach(cleanup);

async function useViewport(width: number, height: number) {
  const { page } = (await import("vitest/browser")) as unknown as {
    page: { viewport: (width: number, height: number) => Promise<void> };
  };
  await page.viewport(width, height);
}

function box(element: Element) {
  const { top, bottom, left, right, width, height } = element.getBoundingClientRect();
  return { top, bottom, left, right, width, height, centerY: top + height / 2 };
}

function near(a: number, b: number) {
  return Math.abs(a - b) <= 1;
}

/** One member row: its model-name trigger, icon, optional reasoning label, and trailing controls. */
function memberRow(member: string) {
  const name = screen.getByLabelText(`Model for ${member}`);
  // The row grid owns the name's placement wrapper.
  const grid = name.closest('[class*="col-start-2"]')?.parentElement;
  const icon = grid?.querySelector('[class*="col-start-1"]');
  const controls = grid?.querySelector("[data-crew-member-controls]");
  const pill = controls?.firstElementChild;
  const fast = screen.getByLabelText(`Fast for ${member}`);
  if (!grid || !icon || !controls || !pill) throw new Error(`no row for ${member}`);
  const reasoning = screen.queryByLabelText(`Reasoning for ${member}`);
  const details = grid.querySelector('[aria-label="Role details"]');
  return {
    name: box(name),
    icon: box(icon),
    reasoning: reasoning ? box(reasoning) : null,
    controls: box(controls),
    pill: box(pill),
    fast: box(fast),
    details: details ? box(details) : null,
  };
}

/** The pill, Fast toggle, and trailing slot share their right edges and widths in every row. */
function expectControlsInOneColumn(rows: ReturnType<typeof memberRow>[]) {
  const [first, ...rest] = rows;
  if (!first) throw new Error("no rows to compare");
  for (const row of rest) {
    expect(near(row.controls.right, first.controls.right)).toBe(true);
    expect(near(row.controls.left, first.controls.left)).toBe(true);
    expect(near(row.pill.left, first.pill.left)).toBe(true);
    expect(near(row.pill.right, first.pill.right)).toBe(true);
    expect(near(row.fast.left, first.fast.left)).toBe(true);
    expect(near(row.fast.right, first.fast.right)).toBe(true);
  }
}

it("stacks a member with a reasoning label on two touch-sized lines in the compact layout", async () => {
  await useViewport(390, 800);
  renderWithI18n(<Rows />);
  await waitFor(() => expect(document.documentElement).toHaveAttribute("data-compact-layout"));

  const lead = memberRow("Lead");
  const builder = memberRow("Builder");
  if (!lead.reasoning || !builder.reasoning || !builder.details) {
    throw new Error("a stacked row lost its reasoning label or its details control");
  }
  // The icon, the model name, and the controls share the first line.
  for (const row of [lead, builder]) {
    expect(row.name.left).toBeGreaterThan(row.icon.right);
    expect(near(row.icon.centerY, row.name.centerY)).toBe(true);
    expect(near(row.name.centerY, row.controls.centerY)).toBe(true);
    expect(near(row.name.centerY, row.pill.centerY)).toBe(true);
    // The reasoning label takes the second line, under the name.
    if (!row.reasoning) throw new Error("a stacked row lost its reasoning label");
    expect(row.reasoning.top).toBeGreaterThanOrEqual(row.name.bottom - 1);
    expect(row.reasoning.left).toBe(row.name.left);
    // Nothing from the controls reaches the second line.
    expect(row.controls.bottom).toBeLessThanOrEqual(row.reasoning.top + 1);
  }
  // The role pill ends before the Fast toggle, which ends before the trailing slot.
  expect(builder.pill.right).toBeLessThanOrEqual(builder.fast.left);
  expect(builder.fast.right).toBeLessThanOrEqual(builder.details.left + 1);
  expect(near(builder.controls.right, builder.details.right)).toBe(true);
  // Every control keeps the compact 44px touch target.
  expect(lead.name.height).toBeGreaterThanOrEqual(44);
  expect(builder.reasoning.height).toBeGreaterThanOrEqual(44);
  expect(builder.details.height).toBeGreaterThanOrEqual(44);
  // A long name keeps most of the line the controls leave it.
  expect(builder.name.width).toBeGreaterThanOrEqual(120);
});

it("keeps a member without a reasoning label on one touch-sized line in the compact layout", async () => {
  await useViewport(390, 800);
  renderWithI18n(<Rows />);
  await waitFor(() => expect(document.documentElement).toHaveAttribute("data-compact-layout"));

  const scoutRow = memberRow("Scout");
  expect(scoutRow.reasoning).toBeNull();
  if (!scoutRow.details) throw new Error("the scout row lost its controls");
  // The icon, the model name, the role pill, and the controls share the line.
  expect(scoutRow.name.left).toBeGreaterThan(scoutRow.icon.right);
  for (const center of [
    scoutRow.name.centerY,
    scoutRow.controls.centerY,
    scoutRow.pill.centerY,
    scoutRow.details.centerY,
  ]) {
    expect(near(scoutRow.icon.centerY, center)).toBe(true);
  }
  expect(scoutRow.name.height).toBeGreaterThanOrEqual(44);
  expect(scoutRow.details.height).toBeGreaterThanOrEqual(44);
  // One 44px line: the controls do not reach below it.
  expect(scoutRow.details.bottom - scoutRow.name.top).toBeLessThanOrEqual(46);
});

it("lines the role pill, Fast toggle, and trailing slot up in one column across stacked and single-line rows in the compact layout", async () => {
  await useViewport(390, 800);
  renderWithI18n(<Rows />);
  await waitFor(() => expect(document.documentElement).toHaveAttribute("data-compact-layout"));

  // Lead and Builder stack (reasoning label); Scout is a single line; the lead's
  // trailing slot is a spacer and the helpers' is the role-details button.
  const rows = [memberRow("Lead"), memberRow("Builder"), memberRow("Scout")];
  expectControlsInOneColumn(rows);
  for (const row of rows.slice(1)) {
    if (!row.details) throw new Error("a helper row lost its role-details control");
    expect(near(row.details.right, row.controls.right)).toBe(true);
  }
});

it("keeps the two 16px lines of the desktop row", async () => {
  await useViewport(1280, 800);
  renderWithI18n(<Rows />);
  await waitFor(() => expect(document.documentElement).not.toHaveAttribute("data-compact-layout"));

  const builder = memberRow("Builder");
  const scoutRow = memberRow("Scout");
  if (!builder.reasoning || !builder.details || !scoutRow.details) {
    throw new Error("a row lost its reasoning label or its controls");
  }
  expect(builder.name.height).toBeLessThanOrEqual(17);
  expect(builder.reasoning.top).toBeGreaterThanOrEqual(builder.name.bottom - 1);
  expect(builder.reasoning.bottom - builder.name.top).toBeLessThanOrEqual(40);
  expect(builder.reasoning.left).toBe(builder.name.left);
  // The icon and the controls sit on the row's center line, between the two text lines.
  for (const row of [builder, scoutRow]) {
    if (!row.details) throw new Error("a row lost its controls");
    expect(near(row.icon.centerY, row.details.centerY)).toBe(true);
  }
  expect(near(builder.icon.centerY, (builder.name.top + builder.reasoning.bottom) / 2)).toBe(true);
  // The lead, a reasoning-label helper and a plain helper share one controls column.
  expectControlsInOneColumn([memberRow("Lead"), builder, scoutRow]);
});

it("grows the Add role wrapper to the 44px button target in compact layout without overlapping the row above", async () => {
  await useViewport(390, 800);
  renderWithI18n(
    <div style={{ width: ROW_WIDTH, padding: "0 6px" }} className="flex flex-col gap-0.5">
      <CrewMemberRow
        model={model}
        role={scout}
        selection={scout.selection}
        isLead={false}
        isEdited={false}
        isEditing={false}
        onEditToggle={noop}
        onSelectionChange={noop}
        onRoleChange={noop}
        onRemoveRole={noop}
      />
      <AddCrewRoleMenu
        providers={helperOptions.providers}
        isDisabled={false}
        selectionFor={helperOptions.selectionFor}
        onAdd={noop}
      />
    </div>,
  );
  await waitFor(() => expect(document.documentElement).toHaveAttribute("data-compact-layout"));

  const scoutRow = memberRow("Scout");
  const addButton = screen.getByRole("button", { name: "Model for the new role" });
  const addWrapper = addButton.parentElement?.parentElement;
  if (!addWrapper) throw new Error("AddCrewRoleMenu wrapper missing");
  const addButtonBox = box(addButton);
  const addWrapperBox = box(addWrapper);

  expect(addButtonBox.height).toBeGreaterThanOrEqual(44);
  expect(addWrapperBox.height).toBeGreaterThanOrEqual(addButtonBox.height - 1);
  expect(addButtonBox.top).toBeGreaterThanOrEqual(addWrapperBox.top - 1);
  expect(addWrapperBox.top).toBeGreaterThanOrEqual(scoutRow.name.bottom - 1);
});
