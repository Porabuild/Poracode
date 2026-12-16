import { reportSettingsError } from "../BackendSettingsNotifications";
import { msg } from "@/shared/messages";
import { SettingsDocumentError } from "./settingsDocument";

export type ManagedSettingsReplaceResult =
  | { readonly ok: true; readonly directorySyncError?: string }
  | { readonly ok: false; readonly reason: "baseline_mismatch" };

export interface SettingsPersistenceOptions {
  assertActive(): void | Promise<void>;
  /** Runs synchronously immediately after the native atomic replacement commits. */
  committed(): void;
  reportError?(error: unknown): void;
  /** Managed host performs the compare-and-swap, atomic replace, and directory sync. */
  managedReplace(
    expectedContents: string | null,
    contents: string,
  ): Promise<ManagedSettingsReplaceResult>;
  /** Exact bytes observed by the active authority; null represents ENOENT. */
  expectedContents: string | null;
}

/** Persist only through the managed host's compare-and-swap atomic replace. */
export async function persistSettingsDocument(
  _path: string,
  contents: string,
  options: SettingsPersistenceOptions,
): Promise<void> {
  if (!Object.hasOwn(options, "expectedContents") || options.expectedContents === undefined)
    throw new Error("Settings persistence requires its observed native baseline.");
  if (typeof options.managedReplace !== "function")
    throw new Error("Settings persistence requires the managed host writer.");
  await options.assertActive();
  const result = await options.managedReplace(options.expectedContents, contents);
  if (!result.ok) throw new SettingsDocumentError("corrupt", msg("settings.dataNotPrepared"));
  // The managed process has committed the file. Publish synchronously before
  // reporting a post-commit durability warning so callers cannot replay it.
  options.committed();
  if (result.directorySyncError)
    reportSettingsError(new Error(result.directorySyncError), options.reportError);
}
