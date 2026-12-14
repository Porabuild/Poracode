import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HostOwnerLease } from "@/backend/ownership/hostOwnerLease";
import { resolveHostRootPaths } from "@/backend/ownership/hostRootPaths";
import { configureSettingsTestManagedHost } from "@/backend/settings/settingsAuthority.testFixtures";
import { readSharedSettingsFile, writeSharedSettingsFile } from "@/host/sharedSettingsFile";
import { resolvePoracodePaths } from "@/shared/poracodePaths";
import { REDACTED_SECRET_VALUE, isEncryptedSecret } from "@/shared/secretFormat";
import { defaultSharedSettings } from "@/shared/settings";
import { composeHeadlessSettingsAuthority } from "./headlessSettingsAuthority";

vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  const fixture = await import("@/backend/settings/settingsTestManagedHost");
  return {
    ...actual,
    getAsyncDatabaseWrites: () =>
      fixture.getSettingsTestAsyncDatabaseWrites(
        actual.getAsyncDatabaseWrites() as never,
      ) as ReturnType<typeof actual.getAsyncDatabaseWrites>,
  };
});
vi.mock("@/host/managedHost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/managedHost")>();
  const fixture = await import("@/backend/settings/settingsTestManagedHost");
  return { ...actual, bindManagedHost: fixture.bindSettingsTestManagedHost };
});

it("updates and removes only the addressed profile through the standalone gateway", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "headless-profile-settings-")));
  const lease = HostOwnerLease.acquire(resolveHostRootPaths(join(root, "profile")), "headless");
  const paths = resolvePoracodePaths(lease.paths.dataRoot);
  const readSettings = () => readSharedSettingsFile(paths.settingsPath);
  let authority: Awaited<ReturnType<typeof composeHeadlessSettingsAuthority>> | undefined;
  try {
    mkdirSync(lease.paths.dataRoot, { recursive: true });
    const machineCredentials = { grok: { sdkApiKey: "lc-safe:v1:legacy-machine-fixture" } };
    writeSharedSettingsFile(paths.settingsPath, {
      ...defaultSharedSettings,
      machineSettings: { local: { agentSettings: machineCredentials } },
    });
    configureSettingsTestManagedHost(lease.paths.dataRoot);
    authority = await composeHeadlessSettingsAuthority(
      {
        lease,
        paths,
        secretStorageKey: "",
        credentialCapabilities: {
          mode: "headless-file",
          canPersistSecrets: true,
          assertCanPersistSecrets: () => lease.assertActive(),
        },
      },
      {
        assertPreparedDatabaseForWrite: () => {},
        readProject: () => null,
        writeProject: async () => {},
        projectsChanged: () => {},
      },
    );
    expect(authority.readSettings()).toEqual(readSettings());
    const gateway = authority.remoteSettingsGateway(authority.mcpSettings);
    for (const id of ["work", "sibling"]) {
      await gateway.commandAgentProfiles({
        kind: "create",
        payload: {
          driver: "grok",
          id,
          displayName: id,
          environment: { CURSOR_API_KEY: { value: `standalone-fixture-${id}`, sensitive: true } },
        },
      });
    }
    expect(authority.readSettings()).toEqual(readSettings());
    const before = readSettings().agentInstances;
    const secret = before.work?.environment?.CURSOR_API_KEY?.value;
    expect(isEncryptedSecret(secret ?? "")).toBe(true);
    const retainedVisibility = { "grok:sibling": ["sibling-model"], "grok-acp": ["base-model"] };
    const visibility = {
      ...retainedVisibility,
      "grok:work": ["work-model"],
      "grok:work-sdk": ["work-sdk-model"],
      "grok:work-acp": ["work-acp-model"],
    };
    await authority.editSettingsFields(
      ["hiddenModels", "machineSettings", "providerConfigs"],
      () => ({
        hiddenModels: visibility,
        machineSettings: { local: { hiddenModels: visibility, agentSettings: machineCredentials } },
        providerConfigs: {
          "grok:work": { model: "work-sdk-model", runtimeVariant: "sdk" },
          grok: { model: "base-model", runtimeVariant: "acp" },
        },
      }),
    );
    expect(authority.readSettings()).toEqual(readSettings());
    const response = await gateway.commandAgentProfiles({
      kind: "update",
      instanceId: "work",
      displayName: "Renamed",
      enabled: false,
    });
    expect(response.profiles.work).toMatchObject({
      displayName: "Renamed",
      enabled: false,
      environment: { CURSOR_API_KEY: { value: REDACTED_SECRET_VALUE } },
    });
    expect(readSettings().agentInstances.work?.environment?.CURSOR_API_KEY?.value).toBe(secret);
    const stale = readSettings();
    const removed = await gateway.commandAgentProfiles({ kind: "remove", instanceId: "work" });
    expect(Object.keys(removed.profiles)).toEqual(["sibling"]);
    const assertCleaned = () => {
      const stored = readSettings();
      expect(stored.agentInstances).toEqual({ sibling: before.sibling });
      expect(stored.hiddenModels).toEqual(retainedVisibility);
      expect(stored.machineSettings).toEqual({
        local: { hiddenModels: retainedVisibility, agentSettings: machineCredentials },
      });
      expect(stored.providerConfigs).toEqual({
        grok: { model: "base-model", runtimeVariant: "acp" },
      });
    };
    assertCleaned();
    await expect(authority.editPreferences(() => stale)).resolves.toMatchObject({
      status: "committed",
    });
    assertCleaned();
    expect(readFileSync(paths.settingsPath, "utf8")).not.toContain("standalone-fixture-");
  } finally {
    await authority?.dispose();
    lease.release();
    rmSync(root, { recursive: true, force: true });
  }
});
