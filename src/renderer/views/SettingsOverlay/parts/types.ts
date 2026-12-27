/** Every fixed Settings section id; provider pages add `agents:<kind>` at runtime. */
export const SETTINGS_SECTIONS = [
  "profile",
  "workspaces",
  "general",
  "audio",
  "appearance",
  "terminal",
  "threads",
  "git",
  "worktrees",
  "notifications",
  "privacy",
  "ai",
  "acpRegistry",
  "agentsGeneral",
  "remoteAccess",
  "remoteServers",
  "search",
  "shortcuts",
  "agents",
  "skills",
  "memory",
  "mcpServers",
  "plugins",
  "crews",
  "browser",
  "usage",
  "import",
  "archived",
  "changelog",
  "about",
  "experimental",
  "dev",
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number] | `agents:${string}`;

export function isAgentsSection(section: SettingsSection): boolean {
  return (
    section === "agents" ||
    section === "acpRegistry" ||
    section === "agentsGeneral" ||
    section.startsWith("agents:")
  );
}
