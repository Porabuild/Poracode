import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { i18n } from "@/renderer/i18n/i18n";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { ProviderModelCrewSection } from "@/renderer/components/common/ProviderModelMenu/ProviderModelMenu";
import { applyCrewComposerControls } from "@/renderer/components/crew/applyCrewComposerControls";
import type { CrewHelperOptions } from "@/renderer/components/crew/crewHelperOptions";
import type { CrewRosterModel } from "@/renderer/components/crew/crewComposerModel";
import {
  LEGACY_CREW_BINDING_VERSION,
  type CrewMemberSelection,
  type CrewRole,
} from "@/shared/crew";
import { ThreadComposer, type ComposerControl } from "./ThreadComposer";

const { getDroppedFilePaths, isCompactClientSurfaceMock } = vi.hoisted(() => ({
  getDroppedFilePaths: vi.fn<(files: File[]) => string[]>(),
  isCompactClientSurfaceMock: vi.fn<() => boolean>(() => false),
}));

vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  isCompactClientSurface: isCompactClientSurfaceMock,
  readBridge: () => ({ getDroppedFilePaths }),
}));

const MODEL_LABEL = "Muse Wonder Full 1.0";
const CREW_SUMMARY = "Muse Wonder Full 1.0 + Muse Ember 1.0";
const CREW_NAME = "Muse Crew";

const crewSection: ProviderModelCrewSection = {
  entries: [],
  canCreate: false,
  current: { name: CREW_NAME },
  currentCrewId: "crew-1",
  onSelect: vi.fn<(choice: { crewId: string } | { newCrew: true }) => void>(),
};

const helperOptions: CrewHelperOptions = {
  providers: [],
  ranked: [],
  modelLabelOf: (selection) => selection.model,
  selectionFor: (agentKind, model) => ({ agentKind, model }),
  defaultSelectionFor: () => undefined,
};

const lead: CrewMemberSelection = { agentKind: "muse", model: "wonder-full", effort: "high" };
const role: CrewRole = {
  id: "sidekick",
  label: "Sidekick",
  selection: { agentKind: "muse", model: "ember-1.0", effort: "low" },
};

const roster: CrewRosterModel = {
  binding: {
    version: LEGACY_CREW_BINDING_VERSION,
    policy: "crew-first",
    roles: [role],
  },
  lead,
  helperOptions,
  roleTemplates: [],
  leadProviders: [],
  summary: CREW_SUMMARY,
  isDraft: true,
  isDisabled: false,
  onBindingChange: () => {},
  onLeadChange: () => {},
  onSaveToCrew: () => {},
  onSaveAsNewCrew: () => {},
};

const providerControl: ComposerControl = {
  kind: "provider-model",
  providers: [
    {
      kind: "muse",
      label: "Muse",
      capabilities: {
        models: [{ id: "wonder-full", label: MODEL_LABEL }],
        efforts: [],
        modelEfforts: {},
        modes: [],
        approvalPolicies: [],
        sandboxModes: [],
        supportsResume: true,
        supportsDirectInput: true,
        liveInputMode: "server",
        presentationMode: "gui",
        settingDefs: [],
      },
    },
  ],
  currentAgentKind: "muse",
  currentModel: "wonder-full",
  hideLabelOnWrap: true,
  tier: 5,
  onChange: vi.fn<(next: { agentKind: string; model: string }) => void>(),
};

const permissionControl: ComposerControl = {
  value: "bypass",
  options: [{ id: "bypass", label: "Bypass Permissions" }],
  iconKind: "permission",
  hideLabelOnWrap: true,
  tier: 1,
};

const controls = applyCrewComposerControls([providerControl, permissionControl], {
  crewSection,
  roster,
});

async function useViewport(width: number, height: number) {
  const { page } = (await import("vitest/browser")) as unknown as {
    page: { viewport: (width: number, height: number) => Promise<void> };
  };
  await page.viewport(width, height);
}

beforeEach(async () => {
  i18n.loadAndActivate({ locale: "en", messages: {} });
  isCompactClientSurfaceMock.mockReturnValue(false);
  // A desktop viewport keeps the media-query compact surface off so the
  // trigger renders its summary instead of the mobile "+N" branch.
  await useViewport(1280, 720);
});

afterEach(cleanup);

function renderAtWidth(width: number) {
  return render(
    <div style={{ width }}>
      <ThreadComposer
        controls={controls}
        // The non-compact draft always renders its after-controls (add menu
        // + voice); a stub of the same width keeps the measured toolbar
        // width honest instead of overstating what the draft offers.
        afterControls={<button type="button" aria-label="Voice" style={{ width: 64 }} />}
        placeholder="Send a message..."
        prompt=""
        submitDisabled
        submitLabel="Send message"
        onPromptChange={() => {}}
        onSubmit={() => {}}
      />
    </div>,
  );
}

function toolbar(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>(".poracode-composer-toolbar");
  if (!el) throw new Error("toolbar missing");
  return el;
}

function visibleCrewSummary(): HTMLElement {
  const matches = screen.getAllByText(CREW_SUMMARY);
  const visible = matches.find((el) => !el.closest('[aria-hidden="true"]'));
  if (!visible) throw new Error("visible crew summary missing");
  return visible;
}

async function settleToolbar(container: HTMLElement): Promise<number> {
  let level = -1;
  await vi.waitFor(() => {
    const raw = toolbar(container).getAttribute("data-wrap-level");
    if (raw === null) throw new Error("wrap level missing");
    level = Number.parseInt(raw, 10);
    expect(Number.isNaN(level)).toBe(false);
  });
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
  level = Number.parseInt(toolbar(container).getAttribute("data-wrap-level") ?? "-1", 10);
  return level;
}

it("keeps the crew label visible at draft width and collapses it when genuinely narrow", async () => {
  const wide = renderAtWidth(720);
  const wideLevel = await settleToolbar(wide.container);
  expect(wideLevel).toBeLessThan(4);
  expect(getComputedStyle(visibleCrewSummary()).display).not.toBe("none");
  wide.unmount();
  cleanup();

  const narrow = renderAtWidth(400);
  const narrowLevel = await settleToolbar(narrow.container);
  expect(narrowLevel).toBeGreaterThanOrEqual(4);
});
