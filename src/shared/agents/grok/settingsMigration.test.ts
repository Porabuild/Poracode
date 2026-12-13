import { expect, it } from "vitest";
import { modelPickerEntryIdentity, normalizeSharedSettings } from "../../settings";

it("keeps overlapping historical SDK and ACP picks in their original order", () => {
  const favorites = [
    { agentKind: "cursor:work", modelId: "shared", presentationMode: "gui" },
    { agentKind: "grok:work", modelId: "shared", presentationMode: "gui" },
    { agentKind: "cursor", modelId: "retired", presentationMode: "terminal" },
    { agentKind: "grok", modelId: "active", presentationMode: "terminal" },
  ];
  const settings = normalizeSharedSettings({ favoriteModels: favorites, recentModels: favorites });
  const expected = [
    { ...favorites[0], agentKind: "grok:work", runtimeVariant: "sdk" },
    { ...favorites[1], runtimeVariant: "acp" },
    { ...favorites[2], agentKind: "grok", runtimeVariant: "retired" },
    { ...favorites[3], runtimeVariant: "cli" },
  ];
  expect(settings.favoriteModels).toEqual(expected);
  expect(settings.recentModels).toEqual(expected);
  expect(new Set(settings.favoriteModels.map(modelPickerEntryIdentity)).size).toBe(4);
  expect(normalizeSharedSettings(settings)).toEqual(settings);
});

it("migrates the base SDK credential and remembered selection without overriding canonical Grok settings", () => {
  const credential = "lc-safe:v1:original-ciphertext";
  const settings = normalizeSharedSettings({
    agentSettings: { cursor: { sdkApiKey: credential }, grok: { example: true } },
    providerConfigs: { "cursor:work": { model: "shared" } },
    providerOrder: ["claude", "cursor:work", "grok:work", "grok"],
  });
  expect(settings.agentSettings).toEqual({ grok: { sdkApiKey: credential, example: true } });
  expect(settings.providerConfigs).toEqual({
    "grok:work": { model: "shared", runtimeVariant: "sdk" },
  });
  expect(settings.providerOrder).toEqual(["claude", "grok:work", "grok"]);
});

it("replays former SDK visibility choices in both scope modes and keeps explicit canonical choices", () => {
  const settings = normalizeSharedSettings({
    hiddenModels: {
      cursor: ["legacy-global"],
      grok: ["canonical-global"],
      "cursor-sdk": ["old-scoped"],
      "grok-sdk": [],
      "cursor:work": ["old-profile-global"],
      "cursor:work-sdk": ["old-profile-sdk"],
      "cursor:personal": ["old-fallback"],
      "grok:work-acp": ["keep-acp"],
      codex: ["keep-other-provider"],
    },
    providerOrder: ["cursor", "claude", "grok", "cursor:work"],
    disabledAgents: ["cursor:work", "gemini", "grok:work"],
    machineScopeModes: {
      providerOrder: "per-machine",
      hiddenModels: "per-machine",
      disabledAgents: "per-machine",
    },
    machineSettings: {
      local: {
        hiddenModels: { "cursor-sdk": ["local-base"], "cursor:work-sdk": ["local-profile"] },
        disabledAgents: ["cursor:work"],
        providerOrder: ["cursor:work", "cursor"],
      },
    },
  });
  expect(settings.hiddenModels).toEqual({
    grok: ["canonical-global"],
    "grok-sdk": [],
    "grok:work": ["old-profile-global"],
    "grok:work-sdk": ["old-profile-sdk"],
    "grok:personal": ["old-fallback"],
    "grok:personal-sdk": ["old-fallback"],
    "grok:work-acp": ["keep-acp"],
    codex: ["keep-other-provider"],
  });
  expect(settings.providerOrder).toEqual(["claude", "grok", "grok:work"]);
  expect(settings.disabledAgents).toEqual(["gemini", "grok:work"]);
  expect(settings.machineSettings.local).toEqual({
    hiddenModels: { "grok-sdk": ["local-base"], "grok:work-sdk": ["local-profile"] },
    disabledAgents: ["grok:work"],
    providerOrder: ["grok:work", "grok"],
  });
  expect(normalizeSharedSettings(settings)).toEqual(settings);
});

it("keeps a legacy unsuffixed visibility key with its exact profile when an id ends in -sdk", () => {
  const hiddenModels = {
    "cursor:work": ["work-wide"],
    "cursor:work-sdk": ["sibling-wide"],
    "cursor:spare": ["spare-wide"],
  };
  const settings = normalizeSharedSettings({
    agentInstances: {
      work: { driver: "cursor", id: "work" },
      "work-sdk": { driver: "cursor", id: "work-sdk" },
      "spare-sdk": { driver: "cursor", id: "spare-sdk" },
    },
    hiddenModels,
    machineSettings: { local: { hiddenModels } },
  });
  const expected = {
    "grok:work": ["work-wide"],
    "grok:work-sdk": ["sibling-wide"],
    "grok:work-sdk-sdk": ["sibling-wide"],
    "grok:spare": ["spare-wide"],
  };
  expect(settings.hiddenModels).toEqual(expected);
  expect(settings.machineSettings.local?.hiddenModels).toEqual(expected);
  expect(normalizeSharedSettings(settings)).toEqual(settings);
});

it("unifies legacy cursor and scoped grok usage preferences without disabling enabled grok accounts", () => {
  const settings = normalizeSharedSettings({
    usage: {
      providerOrder: ["claude", "cursor", "cursor:work", "grok:work@native", "codex"],
      collapsedProviders: ["cursor:work", "grok:personal@wsl:Ubuntu"],
      disabledProviders: ["cursor", "grok", "grok:work@native"],
      sidebarHiddenProviders: ["cursor", "grok:work@wsl:Ubuntu"],
      providerRefreshIntervals: { cursor: 10, "cursor:work": 15, grok: 20 },
      selectedRingGroups: { "cursor:work": "default" },
    },
  });
  expect(settings.usage).toMatchObject({
    providerOrder: ["claude", "grok", "grok:work", "codex"],
    collapsedProviders: ["grok:work", "grok:personal"],
    disabledProviders: ["grok"],
    sidebarHiddenProviders: [],
    providerRefreshIntervals: { grok: 20, "grok:work": 15 },
    selectedRingGroups: { "grok:work": "default" },
  });
  expect(normalizeSharedSettings(settings)).toEqual(settings);

  const cursorOnlyDisabled = normalizeSharedSettings({
    usage: { disabledProviders: ["cursor", "grok:work@native"] },
  });
  expect(cursorOnlyDisabled.usage.disabledProviders).toEqual([]);
  expect(normalizeSharedSettings(cursorOnlyDisabled)).toEqual(cursorOnlyDisabled);
});
