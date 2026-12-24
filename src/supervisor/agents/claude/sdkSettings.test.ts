import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { expect, it, vi } from "vitest";
import { claudeSdkSettingsEnv, enableBashEditDiff } from "./sdkSettings";

it("applies PowerShell only to native Windows SDK execution", () => {
  const values = { usePowershellTool: true, noFlicker: false };
  const windows = { kind: "windows", path: "C:\\project" } as const;
  expect(claudeSdkSettingsEnv(windows, values)).toEqual({
    CLAUDE_CODE_USE_POWERSHELL_TOOL: "1",
    CLAUDE_CODE_SCROLL_SPEED: "5",
  });
  expect(
    claudeSdkSettingsEnv(
      {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/project",
        uncPath: "\\\\wsl$\\Ubuntu\\project",
      },
      values,
    ),
  ).toEqual({ CLAUDE_CODE_SCROLL_SPEED: "5" });
});

it.each([
  ["turns shell edit diffs on when nothing set them", {}, true],
  ["keeps an explicit opt-out", { bashEditDiffEnabled: false }, false],
  ["leaves an explicit opt-in alone", { bashEditDiffEnabled: true }, false],
])("%s", async (_name, effective, applies) => {
  const applyFlagSettings = vi.fn<Query["applyFlagSettings"]>().mockResolvedValue(undefined);
  await enableBashEditDiff({
    getSettings: async () => ({ effective }),
    applyFlagSettings,
  } as unknown as Query);
  expect(applyFlagSettings.mock.calls).toEqual(applies ? [[{ bashEditDiffEnabled: true }]] : []);
});

it("leaves the CLI default when its settings cannot be read", async () => {
  const applyFlagSettings = vi.fn<Query["applyFlagSettings"]>().mockResolvedValue(undefined);
  await enableBashEditDiff({ applyFlagSettings } as unknown as Query);
  await enableBashEditDiff({
    getSettings: () => Promise.reject(new Error("unsupported request")),
    applyFlagSettings,
  } as unknown as Query);
  expect(applyFlagSettings).not.toHaveBeenCalled();
});
