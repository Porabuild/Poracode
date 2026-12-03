import { describe, expect, it } from "vitest";
import { sensitiveAgentSettingKeys } from "@/shared/agentSecrets";
import { AGENT_PROFILE_DRIVERS } from "@/shared/contracts/agentProfiles";
import { defaultSharedSettings, type SharedSettings } from "@/shared/settings";
import type { SettingsEdit, SettingsSubject } from "@/shared/settingsTransactions";
import {
  authorizeSettingsCommandSubjects,
  authorizeSettingsPreferences,
} from "./settingsAccessPolicy";

const profileDriver = AGENT_PROFILE_DRIVERS[0]!.driver;
const profile = {
  id: "work",
  driver: profileDriver,
  environment: { TOKEN: { value: "lc-safe:v1:fixture", sensitive: true } },
};
const profileSubject = { kind: "entry", field: "agentInstances", key: "work" } as const;
function settings(): SharedSettings {
  return {
    ...structuredClone(defaultSharedSettings),
    agentInstances: { work: structuredClone(profile) },
  };
}
function edit(subject: SettingsSubject): SettingsEdit {
  return { subject, expectedRevision: "missing", operation: "delete" };
}
function sensitiveAgentFixture() {
  const kind = AGENT_PROFILE_DRIVERS.find(
    ({ driver }) => sensitiveAgentSettingKeys(driver).length > 0,
  )!.driver;
  const key = sensitiveAgentSettingKeys(kind)[0]!;
  const previous = settings();
  previous.agentSettings = { [kind]: { [key]: "lc-safe:v1:fixture", ordinary: true } };
  return { kind, key, previous };
}

describe("authorizeSettingsPreferences", () => {
  it("refuses a driver change that previously bypassed the profile environment guard", () => {
    const previous = settings();
    const next = settings();
    next.agentInstances.work = {
      ...profile,
      driver: "fixture-plugin",
      environment: { TOKEN: { value: "ordinary-replacement", sensitive: false } },
    };
    expect(authorizeSettingsPreferences([edit(profileSubject)], previous, next)).toBe(false);
  });

  it.each([
    "classification",
    "plaintext replacement",
    "environment removal",
    "auth acknowledgement",
  ])("refuses ordinary %s changes on a retained profile", (change) => {
    const previous = settings();
    const next = settings();
    const instance = next.agentInstances.work!;
    if (change === "classification") instance.environment!.TOKEN!.sensitive = false;
    else if (change === "plaintext replacement") instance.environment!.TOKEN!.value = "replacement";
    else if (change === "environment removal") delete instance.environment;
    else instance.authAcknowledged = { native: true };
    expect(authorizeSettingsPreferences([edit(profileSubject)], previous, next)).toBe(false);
  });

  it("allows profile identity and config edits preserving credentials", () => {
    const previous = settings();
    const next = settings();
    next.agentInstances.work = {
      ...next.agentInstances.work!,
      displayName: "Renamed",
      config: { ordinary: true },
    };
    expect(authorizeSettingsPreferences([edit(profileSubject)], previous, next)).toBe(true);
  });

  it("allows intentional profile deletion", () => {
    const previous = settings();
    const next = settings();
    delete next.agentInstances.work;
    expect(authorizeSettingsPreferences([edit(profileSubject)], previous, next)).toBe(true);
  });

  it("refuses profile creation that includes an environment", () => {
    const previous = settings();
    delete previous.agentInstances.work;
    const next = settings();
    expect(authorizeSettingsPreferences([edit(profileSubject)], previous, next)).toBe(false);
  });

  it("allows profile creation without an environment", () => {
    const previous = settings();
    delete previous.agentInstances.work;
    const next = settings();
    delete next.agentInstances.work!.environment;
    expect(authorizeSettingsPreferences([edit(profileSubject)], previous, next)).toBe(true);
  });

  it("refuses marking an undeclared instance environment sensitive", () => {
    const previous = settings();
    previous.agentInstances.work = {
      id: "work",
      driver: "fixture-plugin",
      environment: { TOKEN: { value: "ordinary" } },
    };
    const next = structuredClone(previous);
    next.agentInstances.work!.environment!.TOKEN!.sensitive = true;
    expect(authorizeSettingsPreferences([edit(profileSubject)], previous, next)).toBe(false);
  });

  it("refuses deleting an undeclared instance", () => {
    const previous = settings();
    previous.agentInstances.work = {
      id: "work",
      driver: "fixture-plugin",
      environment: { TOKEN: { value: "ordinary" } },
    };
    const next = structuredClone(previous);
    delete next.agentInstances.work;
    expect(authorizeSettingsPreferences([edit(profileSubject)], previous, next)).toBe(false);
  });

  it.each([
    "acpRegistryInstalledAgents",
    "acpRegistryAutoInstallOptOuts",
    "agentHookSupport",
    "crossagentSelectionUsage",
    "crossagentRoutingOverrides",
  ] as const)("refuses ordinary %s commands even when their value is unchanged", (field) => {
    const previous = settings();
    expect(authorizeSettingsPreferences([edit({ kind: "field", field })], previous, previous)).toBe(
      false,
    );
  });

  it("refuses whole-field edits exposing a declared sensitive agent key", () => {
    const { kind, key, previous } = sensitiveAgentFixture();
    const next = structuredClone(previous);
    next.agentSettings[kind]![key] = "plaintext";
    expect(
      authorizeSettingsPreferences(
        [edit({ kind: "field", field: "agentSettings" })],
        previous,
        next,
      ),
    ).toBe(false);
  });

  it("refuses agent-setting edits to a declared sensitive agent key", () => {
    const { kind, key, previous } = sensitiveAgentFixture();
    expect(
      authorizeSettingsPreferences(
        [edit({ kind: "agent-setting", agentKind: kind, key })],
        previous,
        previous,
      ),
    ).toBe(false);
  });

  it("allows agent-setting edits to an ordinary agent key", () => {
    const { kind, previous } = sensitiveAgentFixture();
    const next = structuredClone(previous);
    next.agentSettings[kind]!.ordinary = false;
    expect(
      authorizeSettingsPreferences(
        [edit({ kind: "agent-setting", agentKind: kind, key: "ordinary" })],
        previous,
        next,
      ),
    ).toBe(true);
  });

  it("refuses machine-setting edits exposing a declared sensitive agent key", () => {
    const { kind, key, previous } = sensitiveAgentFixture();
    const next = structuredClone(previous);
    next.agentSettings[kind]!.ordinary = false;
    next.machineSettings = { fixture: { agentSettings: { [kind]: { [key]: "plaintext" } } } };
    expect(
      authorizeSettingsPreferences(
        [edit({ kind: "field", field: "machineSettings" })],
        previous,
        next,
      ),
    ).toBe(false);
  });
});

describe("authorizeSettingsCommandSubjects", () => {
  it("allows the selected profile subject", () => {
    const authorize = authorizeSettingsCommandSubjects([profileSubject]);
    const previous = settings();
    expect(authorize([edit(profileSubject)], previous, previous)).toBe(true);
  });

  it("refuses an unselected profile subject", () => {
    const authorize = authorizeSettingsCommandSubjects([profileSubject]);
    const previous = settings();
    expect(authorize([edit({ ...profileSubject, key: "other" })], previous, previous)).toBe(false);
  });

  it("refuses a mix of selected and unselected edits", () => {
    const authorize = authorizeSettingsCommandSubjects([profileSubject]);
    const previous = settings();
    expect(
      authorize(
        [edit(profileSubject), edit({ kind: "field", field: "themeMode" })],
        previous,
        previous,
      ),
    ).toBe(false);
  });

  it("refuses an empty edit list", () => {
    const authorize = authorizeSettingsCommandSubjects([profileSubject]);
    const previous = settings();
    expect(authorize([], previous, previous)).toBe(false);
  });
});
