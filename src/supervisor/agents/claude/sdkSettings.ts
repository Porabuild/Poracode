import type { Query, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { ProjectLocation } from "@/shared/contracts";
import { agentSettingsEnvironment } from "../base/settingEnvironment";
import { CLAUDE_SETTING_DEFS } from "./capabilities";

/** Apply the same declared provider settings to SDK children as to terminal launches. */
export function claudeSdkSettingsEnv(
  location: ProjectLocation,
  values: Record<string, boolean | string> | undefined,
): Record<string, string> {
  const platform =
    location.kind === "wsl" ? "linux" : location.kind === "windows" ? "win32" : process.platform;
  return agentSettingsEnvironment(CLAUDE_SETTING_DEFS, values, platform);
}

/**
 * Report the files each Bash command changed in every permission mode. By
 * default the CLI does so at most in auto and bypassPermissions, which hides
 * shell edits from the transcript elsewhere. A value from any settings layer
 * wins, and it is read from the running CLI so WSL and custom config
 * directories count too.
 */
export async function enableBashEditDiff(runtime: Query): Promise<void> {
  // `getSettings` exists at runtime but is missing from the SDK's `Query` type.
  const { getSettings } = runtime as Query & {
    getSettings?: () => Promise<{ effective?: Settings } | undefined>;
  };
  if (!getSettings) return;
  try {
    const effective = (await getSettings.call(runtime))?.effective;
    if (!effective || effective.bashEditDiffEnabled !== undefined) return;
    await runtime.applyFlagSettings({ bashEditDiffEnabled: true });
  } catch {
    // Older CLIs reject the request; their own default still applies.
  }
}
