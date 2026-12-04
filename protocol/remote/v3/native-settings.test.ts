import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REMOTE_CONTRACT_REGISTRY } from "../../../src/shared/remote/contract/registry";
import type { RemoteHttpRouteContract } from "../../../src/shared/remote/contract/types";
import {
  remoteSettingsPatchSchema,
  remoteSettingsSchema,
} from "../../../src/shared/remote/protocol";

type Fixture = Record<string, unknown>;

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(here, "fixtures/native-settings.json"), "utf8"),
) as Fixture;

// The settings wire schemas tolerate agentSettings secrets, so the fixture
// sdkApiKey passes through; remoteSettingsSchema strips it downstream and
// hosts run settings through pickRemoteSettings before responding.
const expectedSettingsResponse = {
  settings: {
    agentSettings: {
      cursor: {
        structuredRuntime: "acp",
        sdkApiKey: "fixture-secret-never-surface",
      },
      grok: {
        sdkApiKey: "fixture-grok-secret-never-surface",
      },
    },
    hiddenModels: {},
    disabledAgents: [],
    providerOrder: [],
    usage: {
      autoRefresh: true,
      refreshIntervalMinutes: 5,
      providerRefreshIntervals: {},
      showEstimatedCost: false,
      showInSidebar: true,
      sidebarHiddenProviders: [],
      disabledProviders: [],
      providerOrder: ["codex", "claude"],
      collapsedProviders: ["claude"],
      selectedRingGroups: {},
    },
    followUpBehavior: "steer",
    enabledMcpServers: {
      crossagents: true,
    },
    disabledBuiltInMcpServers: {},
    titleGenProvider: "auto",
    titleGenModel: "",
    titleGenEffort: "",
    titleGenFast: false,
    commitGenProvider: "auto",
    commitGenModel: "",
    commitGenEffort: "",
    commitGenFast: false,
    conflictResolverProvider: "auto",
    conflictResolverModel: "",
    conflictResolverEffort: "",
    conflictResolverFast: false,
    conflictResolverPresentationMode: "gui",
    wslTitleGenProvider: "auto",
    wslTitleGenModel: "",
    wslTitleGenEffort: "",
    wslTitleGenFast: false,
    wslCommitGenProvider: "auto",
    wslCommitGenModel: "",
    wslCommitGenEffort: "",
    wslCommitGenFast: false,
    wslConflictResolverProvider: "auto",
    wslConflictResolverModel: "",
    wslConflictResolverEffort: "",
    wslConflictResolverFast: false,
    wslConflictResolverPresentationMode: "gui",
    commitGenSelection: {
      model: "member-a",
      effort: "",
      fast: false,
      thinking: false,
      contextSize: "default",
      selectionBinding: {
        version: 1,
        kind: "family-member",
        owner: {
          agentKind: "sample-agent",
          presentationMode: "terminal",
        },
        model: "member-a",
        inertValues: {
          effort: "",
          fast: false,
        },
      },
    },
    titleGenSelection: {
      model: "",
    },
    worktreeStorageMode: "global",
    worktreeBasePath: "",
    wslWorktreeBasePath: "",
    searchUseIgnoreFiles: false,
    searchExclude: {
      "**/node_modules": true,
      "**/generated": true,
    },
    prAutomationDefault: "off",
    prMergeMethod: "squash",
  },
};

const {
  usage: _usage,
  searchUseIgnoreFiles: _searchUseIgnoreFiles,
  searchExclude: _searchExclude,
  ...olderHostSettings
} = expectedSettingsResponse.settings;

const expectedOlderHostSettingsResponse = { settings: olderHostSettings };

function route(id: string): RemoteHttpRouteContract {
  const result = REMOTE_CONTRACT_REGISTRY.routes.find((candidate) => candidate.id === id);
  if (!result) throw new Error(`Missing authoritative route ${id}`);
  return result;
}

function requestSchema(id: string) {
  const request = route(id).request;
  if (request.bodyKind !== "json") throw new Error(`${id} is not a JSON request`);
  return request.jsonSchema;
}

function responseSchema(id: string) {
  const response = route(id).response;
  if (response.wireKind !== "json") throw new Error(`${id} is not a JSON response`);
  return response.jsonSchema;
}

describe("native settings fixture", () => {
  it("is accepted by every authoritative producer route schema", () => {
    expect(responseSchema("agent-statuses").parse(fixture.agentStatuses)).toMatchObject({
      windows: [],
      wsl: [],
    });
    expect(responseSchema("provider-usage").parse(fixture.providerUsage)).toEqual(
      fixture.providerUsage,
    );
    expect(responseSchema("profile-devices").parse(fixture.profileDevices)).toEqual(
      fixture.profileDevices,
    );
    expect(requestSchema("profile-core-stats").parse(fixture.statsRequest)).toEqual(
      fixture.statsRequest,
    );
    expect(responseSchema("profile-core-stats").parse(fixture.profileCoreStats)).toEqual(
      fixture.profileCoreStats,
    );
    expect(requestSchema("profile-token-stats").parse(fixture.statsRequest)).toEqual(
      fixture.statsRequest,
    );
    expect(responseSchema("profile-token-stats").parse(fixture.profileTokenStats)).toEqual(
      fixture.profileTokenStats,
    );
    expect(requestSchema("profile-identity").parse(fixture.profileIdentityRequest)).toEqual(
      fixture.profileIdentityRequest,
    );
    expect(responseSchema("profile-identity").parse(fixture.profileIdentityResponse)).toEqual(
      fixture.profileIdentityResponse,
    );
    expect(responseSchema("settings-read").parse(fixture.settingsResponse)).toEqual(
      expectedSettingsResponse,
    );
    expect(responseSchema("settings-write").parse(fixture.settingsResponse)).toEqual(
      expectedSettingsResponse,
    );
  });

  it("documents producer-side unknown stripping and settings secret redaction", () => {
    const agents = responseSchema("agent-statuses").parse(fixture.agentStatuses);
    expect(agents).not.toHaveProperty("futureTopLevel");

    requestSchema("settings-write").parse(fixture.settingsPatch);
    const patch = remoteSettingsPatchSchema.parse(fixture.settingsPatch);
    expect(patch).toMatchObject({ agentSettings: { cursor: { structuredRuntime: "acp" } } });
    expect(patch).toMatchObject({
      usage: {
        providerOrder: ["codex", "claude"],
        collapsedProviders: ["claude"],
      },
    });
    expect(JSON.stringify(patch)).not.toContain("sdkApiKey");

    const wireResponse = responseSchema("settings-read").parse(fixture.settingsResponse) as {
      settings: unknown;
    };
    const response = remoteSettingsSchema.parse(wireResponse.settings);
    expect(response.usage).toMatchObject({
      providerOrder: ["codex", "claude"],
      collapsedProviders: ["claude"],
    });
    expect(JSON.stringify(response)).not.toContain("fixture-secret-never-surface");
    expect(JSON.stringify(response)).not.toContain("fixture-grok-secret-never-surface");
  });

  it("keeps settings reads from older remote-v3 hosts valid without additive preferences", () => {
    const response = structuredClone(fixture.settingsResponse) as {
      settings: Record<string, unknown>;
    };
    delete response.settings.usage;
    delete response.settings.searchUseIgnoreFiles;
    delete response.settings.searchExclude;

    expect(responseSchema("settings-read").parse(response)).toEqual(
      expectedOlderHostSettingsResponse,
    );
  });
});
