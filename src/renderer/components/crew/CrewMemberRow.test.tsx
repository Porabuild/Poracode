import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentCapability } from "@/shared/contracts";
import type { CrewMemberSelection, CrewRole, SavedCrew } from "@/shared/crew";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import type { CrewRosterModel } from "./crewComposerModel";
import type { CrewHelperOptions } from "./crewHelperOptions";
import { CrewMemberRow } from "./CrewMemberRow";

const layout = vi.hoisted(() => ({ compact: false }));

vi.mock("@/renderer/adaptiveLayout", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useCompactLayout: () => layout.compact,
}));

const REASONED_MODEL = "reasoned-0001";
const PLAIN_MODEL = "plain-0002";

const base = {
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

/** A model with reasoning levels: its member row shows a reasoning label. */
const reasoned: AgentCapability = {
  ...base,
  models: [{ id: REASONED_MODEL, label: "Reasoned model" }],
  efforts: ["low", "high"],
  modelEfforts: { [REASONED_MODEL]: ["low", "high"] },
  fastModels: [REASONED_MODEL],
};
/** No reasoning levels: its member row shows no reasoning label. */
const plain: AgentCapability = {
  ...base,
  models: [{ id: PLAIN_MODEL, label: "Plain model" }],
  efforts: [],
  modelEfforts: {},
  fastModels: [],
};

const leadSelection: CrewMemberSelection = {
  agentKind: "codex",
  model: REASONED_MODEL,
  effort: "high",
  fast: false,
};
const builder: CrewRole = {
  id: "builder",
  label: "Builder",
  brief: "Implements changes and runs tests",
  selection: { ...leadSelection, effort: "low" },
};
const scout: CrewRole = {
  id: "scout",
  label: "Scout",
  brief: "Explores code and docs",
  selection: { agentKind: "pi", model: PLAIN_MODEL, fast: false },
};
const savedCrew: SavedCrew = {
  id: "crew-rows",
  name: "Rows crew",
  lead: leadSelection,
  roles: [builder, scout],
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
  defaultSelectionFor: () => ({ agentKind: "codex", model: REASONED_MODEL, effort: "low" }),
};
const model: CrewRosterModel = {
  binding: {
    version: 1,
    crewId: savedCrew.id,
    name: savedCrew.name,
    policy: savedCrew.policy,
    roles: [builder, scout],
  },
  lead: leadSelection,
  savedCrew,
  helperOptions,
  roleTemplates: [],
  leadProviders: helperOptions.providers,
  defaultHelper: { agentKind: "codex", model: REASONED_MODEL, effort: "low" },
  summary: "",
  isDraft: true,
  isDisabled: false,
  onBindingChange: () => {},
  onLeadChange: () => {},
  onSaveToCrew: () => {},
  onSaveAsNewCrew: () => {},
};

function noop() {}

const rowActions = {
  isEdited: false,
  isEditing: false,
  onEditToggle: noop,
  onSelectionChange: noop,
  onRoleChange: noop,
  onRemoveRole: noop,
};

/** A lead and a stacked helper (reasoning label) beside a single-line helper (none). */
function Roster() {
  return (
    <div>
      <CrewMemberRow model={model} selection={leadSelection} isLead {...rowActions} />
      <CrewMemberRow
        model={model}
        role={builder}
        selection={builder.selection}
        isLead={false}
        {...rowActions}
      />
      <CrewMemberRow
        model={model}
        role={scout}
        selection={scout.selection}
        isLead={false}
        {...rowActions}
      />
    </div>
  );
}

function memberRow(member: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-crew-member-row="${member}"]`);
  if (!row) throw new Error(`no row for ${member}`);
  return row;
}

function controlsOf(member: string): HTMLElement {
  const row = memberRow(member);
  const controls = row.querySelector<HTMLElement>("[data-crew-member-controls]");
  if (!controls) throw new Error(`no controls for ${member}`);
  return controls;
}

afterEach(() => {
  cleanup();
  layout.compact = false;
});

describe("CrewMemberRow trailing controls", () => {
  it.each([
    ["compact", true],
    ["desktop", false],
  ])("keeps the role pill in one trailing controls block in every %s row", (_name, compact) => {
    layout.compact = compact;
    renderWithI18n(<Roster />);

    // Lead and Builder show a reasoning label (a stacked row in the compact
    // layout); Scout shows none (a single-line row).
    expect(document.querySelector('[aria-label="Reasoning for Lead"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="Reasoning for Builder"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="Reasoning for Scout"]')).toBeNull();

    for (const [member, pillText] of [
      ["Lead", "Lead"],
      ["Builder", "Builder"],
      ["Scout", "Scout"],
    ] as const) {
      const row = memberRow(member);
      const controls = controlsOf(member);
      // The controls are the row grid's last child, and the only place the
      // pill and the Fast toggle live.
      expect(controls.parentElement).toBe(row);
      expect(row.lastElementChild).toBe(controls);
      expect(controls.textContent).toBe(pillText);
      expect(controls.querySelector(`[aria-label="Fast for ${member}"]`)).not.toBeNull();
      expect(row.querySelectorAll("[data-crew-member-controls]")).toHaveLength(1);
      // The text lines are siblings of the controls, never inside them.
      expect(controls.querySelector('[data-crew-member-line="text"]')).toBeNull();
      expect(controls.querySelector('[data-crew-member-line="meta"]')).toBeNull();
    }
  });

  it("fills the trailing slot of every row, so the lead's pill lines up with a helper's", () => {
    layout.compact = true;
    renderWithI18n(<Roster />);

    // The pill comes first, then the Fast toggle, then one trailing slot.
    for (const member of ["Lead", "Builder", "Scout"]) {
      const controls = controlsOf(member);
      const fast = controls.querySelector(`[aria-label="Fast for ${member}"]`);
      const slot = controls.lastElementChild;
      if (!fast || !slot) throw new Error(`${member} lost its controls`);
      expect(controls.firstElementChild?.textContent).toBe(member);
      expect(fast.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    // The lead's slot is an aria-hidden spacer; a helper's is its role-details button.
    const leadControls = controlsOf("Lead");
    expect(leadControls.lastElementChild).toHaveAttribute("aria-hidden", "true");
    expect(leadControls.querySelector('[aria-label="Role details"]')).toBeNull();
    for (const member of ["Builder", "Scout"]) {
      const controls = controlsOf(member);
      const details = controls.querySelector('[aria-label="Role details"]');
      expect(details).not.toBeNull();
      expect(controls.lastElementChild?.contains(details)).toBe(true);
    }
  });

  it("places the compact controls on the first line of a stacked row and a single-line row alike", () => {
    layout.compact = true;
    renderWithI18n(<Roster />);

    for (const member of ["Lead", "Builder", "Scout"]) {
      const classes = controlsOf(member).className;
      expect(classes).toContain("col-start-3");
      expect(classes).toContain("row-start-1");
      expect(classes).toContain("justify-end");
      expect(classes).not.toContain("row-span-2");
    }
    // The stacked row's reasoning label takes a full-width second line of its own.
    const meta = memberRow("Builder").querySelector('[data-crew-member-line="meta"]');
    expect(meta?.parentElement).toHaveClass("row-start-2", "col-span-2");
  });

  it("shows the edited dot after the model name with no leading column", () => {
    layout.compact = false;
    renderWithI18n(
      <CrewMemberRow
        model={model}
        role={builder}
        selection={builder.selection}
        isLead={false}
        {...rowActions}
        isEdited
      />,
    );

    const row = memberRow("Builder");
    expect(row.className).toContain("grid-cols-[14px_minmax(0,1fr)_auto]");
    const dot = row.querySelector('[aria-label="Changed for this thread"]');
    const nameLine = row.querySelector('[data-crew-member-line="text"]');
    expect(nameLine?.contains(dot)).toBe(true);
    const trigger = row.querySelector('[aria-label="Model for Builder"]');
    if (!trigger || !dot) throw new Error("missing trigger or dot");
    expect(trigger.compareDocumentPosition(dot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps the desktop controls centered across both text lines without oversized row gaps", () => {
    layout.compact = false;
    renderWithI18n(<Roster />);

    for (const member of ["Lead", "Builder", "Scout"]) {
      const row = memberRow(member);
      expect(row.className).not.toContain("min-h-12");
      expect(row.className).not.toContain("gap-y-1");
      const classes = controlsOf(member).className;
      expect(classes).toContain("col-start-3");
      expect(classes).toContain("row-span-2");
      expect(classes).not.toContain("row-start-1");
    }
  });
});
