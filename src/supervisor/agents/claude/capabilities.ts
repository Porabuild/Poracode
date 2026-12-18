/** Default `--permission-mode` when `ThreadConfig.approvalPolicy` is omitted. */
export const CLAUDE_DEFAULT_APPROVAL_POLICY = "auto" as const;

/** Provider-declared Claude settings shared between terminal and SDK launches. */
export const CLAUDE_SETTING_DEFS = [
  {
    key: "usePowershellTool",
    type: "toggle" as const,
    env: { CLAUDE_CODE_USE_POWERSHELL_TOOL: "1" },
    label: "Use PowerShell tool",
    description: "Use PowerShell as the shell tool instead of Bash.",
    default: process.platform === "win32",
    platforms: ["win32"],
  },
  {
    key: "noFlicker",
    type: "toggle" as const,
    env: { CLAUDE_CODE_NO_FLICKER: "1" },
    label: "No flicker mode",
    description: "Reduces terminal flicker in the Claude Code TUI.",
    default: true,
  },
  {
    key: "scrollSpeed",
    type: "select" as const,
    envVar: "CLAUDE_CODE_SCROLL_SPEED",
    label: "TUI scroll speed",
    description: "Scroll speed inside the no-flicker TUI.",
    default: "5",
    options: Array.from({ length: 10 }, (_, i) => ({
      id: String(i + 1),
      label: `${i + 1}x`,
    })),
  },
];
