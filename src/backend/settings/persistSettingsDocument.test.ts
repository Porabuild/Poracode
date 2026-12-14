import { expect, it, vi } from "vitest";
import {
  persistSettingsDocument,
  type SettingsPersistenceOptions,
} from "./persistSettingsDocument";

it("publishes a committed native replacement before reporting directory-sync failure", async () => {
  const failure = "directory fsync unavailable";
  const managedReplace = vi.fn<SettingsPersistenceOptions["managedReplace"]>(async () => ({
    ok: true as const,
    directorySyncError: failure,
  }));
  const committed = vi.fn<() => void>();
  const reportError = vi.fn<(error: unknown) => void>();
  await persistSettingsDocument("/managed/settings.json", '{"version":1}\n', {
    assertActive() {},
    expectedContents: null,
    managedReplace,
    committed,
    reportError,
  });
  expect(managedReplace).toHaveBeenCalledExactlyOnceWith(null, '{"version":1}\n');
  expect(committed).toHaveBeenCalledOnce();
  expect(reportError).toHaveBeenCalledOnce();
  expect(String(reportError.mock.calls[0]?.[0])).toContain(failure);
});

it("delegates managed atomic replacement with its exact baseline and publishes only after success", async () => {
  const assertActive = vi.fn<() => void | Promise<void>>();
  const managedReplace = vi.fn<SettingsPersistenceOptions["managedReplace"]>(async () => ({
    ok: true as const,
  }));
  const committed = vi.fn<() => void>();
  await persistSettingsDocument("/managed/settings.json", '{"version":2}\n', {
    assertActive,
    expectedContents: '{"version":1}\n',
    managedReplace,
    committed,
  });
  expect(assertActive).toHaveBeenCalledOnce();
  expect(managedReplace).toHaveBeenCalledExactlyOnceWith('{"version":1}\n', '{"version":2}\n');
  expect(committed).toHaveBeenCalledOnce();
});

it("does not publish a managed baseline conflict or rewrite through a local fallback", async () => {
  const managedReplace = vi.fn<SettingsPersistenceOptions["managedReplace"]>(async () => ({
    ok: false as const,
    reason: "baseline_mismatch" as const,
  }));
  const committed = vi.fn<() => void>();
  await expect(
    persistSettingsDocument("/managed/settings.json", '{"version":2}\n', {
      assertActive() {},
      expectedContents: null,
      managedReplace,
      committed,
    }),
  ).rejects.toMatchObject({ name: "SettingsDocumentError", kind: "corrupt" });
  expect(committed).not.toHaveBeenCalled();
  expect(managedReplace).toHaveBeenCalledOnce();
});

it("checks the lease before asking native hostd to replace the document", async () => {
  const failure = new Error("settings owner deactivated");
  const managedReplace = vi.fn<SettingsPersistenceOptions["managedReplace"]>(async () => ({
    ok: true as const,
  }));
  const committed = vi.fn<() => void>();
  await expect(
    persistSettingsDocument("/managed/settings.json", '{"version":1}\n', {
      assertActive() {
        throw failure;
      },
      expectedContents: '{"version":0}\n',
      managedReplace,
      committed,
    }),
  ).rejects.toBe(failure);
  expect(managedReplace).not.toHaveBeenCalled();
  expect(committed).not.toHaveBeenCalled();
});
