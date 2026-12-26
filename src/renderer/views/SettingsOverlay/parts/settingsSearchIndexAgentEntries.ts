import { msg } from "@lingui/core/macro";
import type { SettingsSearchEntry } from "./settingsSearchIndex";

/**
 * Search entries for the agent, tooling, and integration settings sections.
 * Kept beside the app-behavior entries in {@link ./settingsSearchIndex}; the
 * two lists concatenate in source order so search result ordering is stable.
 */
export const AGENT_SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  // AI
  {
    section: "ai",
    anchor: "ai.titleGeneration",
    title: msg`Title Generation`,
    description: msg`Generates short titles for new threads.`,
    keywords: "thread name auto naming summary one-shot",
  },
  {
    section: "ai",
    anchor: "ai.commitMessageGeneration",
    title: msg`Commit Message Generation`,
    description: msg`Generates commit messages from staged changes.`,
    keywords: "git commit message staged diff auto write one-shot",
  },
  {
    section: "ai",
    anchor: "ai.conflictResolver",
    title: msg`Conflict Resolver`,
    description: msg`Resolves merge conflicts during rebase or merge.`,
    keywords: "merge conflict rebase resolve git fix",
  },

  // Search
  {
    section: "search",
    anchor: "search.useIgnoreFiles",
    title: msg`Use ignore files`,
    keywords: "gitignore respect ignored files search exclude",
  },
  {
    section: "search",
    anchor: "search.excludePatterns",
    title: msg`Exclude patterns`,
    description: msg`Globs hidden from @file search.`,
    keywords: "glob hide ignore file mention exclude pattern filter",
  },

  // Memory
  {
    section: "memory",
    anchor: "memory.enabled",
    title: msg`Use memory`,
    description: msg`Include memory when a thread starts.`,
    keywords: "memory recall remember preferences injection session start enabled",
  },
  {
    section: "memory",
    anchor: "memory.learning",
    title: msg`Learn from chats`,
    description: msg`Capture new notes after turns finish.`,
    keywords: "memory learn capture notes idle turn finish",
  },
  {
    section: "memory",
    anchor: "memory.captureModel",
    title: msg`Capture model`,
    description: msg`Model that extracts notes from finished turns.`,
    keywords: "memory model cheap capture provider selector",
  },
  {
    section: "memory",
    anchor: "memory.dreamModel",
    title: msg`Dream model`,
    description: msg`Model that merges and consolidates notes.`,
    keywords: "memory model best dream merge provider selector",
  },
  {
    section: "memory",
    anchor: "memory.captureTiming",
    title: msg`When to capture`,
    description: msg`Delay after a turn finishes before capturing notes.`,
    keywords: "memory capture timing settle idle archive done",
  },
  {
    section: "memory",
    anchor: "memory.captureCustomMinutes",
    title: msg`Custom idle minutes`,
    description: msg`Wait this long after a turn finishes.`,
    keywords: "memory custom delay minutes idle settle",
    conditional: true,
  },
  {
    section: "memory",
    anchor: "memory.deletePolicy",
    title: msg`When a thread is deleted`,
    description: msg`Whether to save notes from deleted threads.`,
    keywords: "memory delete forget spool archive",
  },
  {
    section: "memory",
    anchor: "memory.dreamCadence",
    title: msg`Dream schedule`,
    description: msg`How often to consolidate captured notes.`,
    keywords: "memory dream merge daily weekly consolidate",
  },
  {
    section: "memory",
    anchor: "memory.suggestSkills",
    title: msg`Suggest skills`,
    description: msg`Suggest reusable skills from repeated workflows.`,
    keywords: "memory skill suggestion approve workflow",
  },
  {
    section: "memory",
    anchor: "memory.suppressNative",
    title: msg`Prefer Poracode memory`,
    description: msg`Ask agents to use Poracode memory instead of their own.`,
    keywords: "memory native provider suppress duplicate",
  },
  {
    section: "memory",
    anchor: "memory.syncEnabled",
    title: msg`Sync across environments`,
    description: msg`Share global and linked-project memories with paired hosts and WSL.`,
    keywords: "memory sync environments wsl paired host ssh cross-machine",
  },

  // Skills
  {
    section: "skills",
    anchor: "skills.manage",
    title: msg`Skills`,
    description: msg`Manage shared skills across global and project scopes.`,
    keywords: "skills shared agents instructions import enable disable global project provider",
  },

  // MCP Servers
  {
    section: "mcpServers",
    anchor: "mcpServers.manage",
    title: msg`MCP Servers`,
    description: msg`Global MCP servers added to supported agents.`,
    keywords:
      "mcp model context protocol tools server stdio http sse workspace user built-in crossagent routing crossagents subagent delegate delegation guide instructions spawn agent model",
  },
  {
    section: "mcpServers",
    anchor: "mcpServers.projects",
    title: msg`Project MCP servers`,
    description: msg`Open per-project MCP overrides.`,
    keywords: "mcp project workspace scope per-project move override",
  },

  // Plugins
  {
    section: "plugins",
    anchor: "plugins.marketplace",
    title: msg`Plugins`,
    description: msg`Install bundles of skills and MCP servers built for the Agent Plugins specification.`,
    keywords:
      "plugins marketplace extensions apps mcp skills bundles install computer use locked unlock dim brightness",
  },
  {
    section: "crews",
    anchor: "crews.list",
    title: msg`Crews`,
    description: msg`Reusable teams of a lead model and helper roles.`,
    keywords:
      "crews crew lead roles sidekick builder reviewer scout helpers crossagents fusion team",
  },

  // Browser
  {
    section: "browser",
    anchor: "browser.linkOpenTarget",
    title: msg`Open links in`,
    description: msg`Open links inside Poracode or in your system browser.`,
    keywords: "open links target app system external default browser",
    desktopOnly: true,
  },
  {
    section: "browser",
    anchor: "browser.linkPresentationMode",
    title: msg`Show opened links in`,
    description: msg`Where in-app browser tabs open.`,
    keywords: "presentation panel overlay fullscreen reveal browser tab layout",
    desktopOnly: true,
  },
  {
    section: "browser",
    anchor: "browser.allowEval",
    title: msg`Allow eval`,
    keywords: "eval javascript execute run code arbitrary agent security",
    desktopOnly: true,
  },
  {
    section: "browser",
    anchor: "browser.allowDataAccess",
    title: msg`Allow agents to read/write cookies and storage`,
    keywords: "cookies storage localstorage session tokens auth data access read write agent",
    desktopOnly: true,
  },

  // Usage
  {
    section: "usage",
    anchor: "usage.displayMode",
    title: msg`Quota display`,
    description: msg`Display quotas as amount used or remaining.`,
    keywords:
      "remaining left used increase decrease count up down direction meter progress bar ring percentage quota",
  },
  {
    section: "usage",
    anchor: "usage.autoRefreshMinutes",
    title: msg`Default auto-refresh (minutes)`,
    description: msg`Background refresh interval in minutes (0 = manual, min 2).`,
    keywords:
      "automatic update poll interval background fetch refresh frequency default per provider",
  },
  {
    section: "usage",
    anchor: "usage.showInSidebar",
    title: msg`Show circles in sidebar`,
    description: msg`Show compact per-provider usage rings in the sidebar.`,
    keywords: "rings circle indicators usage gauge sidebar compact hide per provider",
  },
  {
    section: "usage",
    anchor: "usage.sidebarVisibility",
    title: msg`Visible in sidebar`,
    description: msg`Choose which providers show usage rings in the sidebar.`,
    keywords: "rings circle indicators usage gauge sidebar compact hide show per provider",
  },
  {
    section: "usage",
    anchor: "usage.showEstimatedCost",
    title: msg`Show estimated cost`,
    description: msg`Estimate cost from local logs at public API rates.`,
    keywords: "price spending money dollars estimate billing cost subscription plans",
  },

  // Agents · General
  {
    section: "agentsGeneral",
    anchor: "agentsGeneral.visibleModels",
    title: msg`Visible models`,
    keywords: "show hide model picker providers toggle filter",
    conditional: true,
  },
  {
    section: "agentsGeneral",
    anchor: "agentsGeneral.modelOrder",
    title: msg`Providers`,
    keywords:
      "reorder rearrange sort providers drag model picker sequence position model order version update upgrade outdated latest agents",
    conditional: true,
  },
  {
    section: "agentsGeneral",
    anchor: "agentsGeneral.providerOrderLock",
    title: msg`Same provider order on all machines`,
    description: msg`Use one provider order across all machines.`,
    keywords: "machine wsl remote lock sync provider order per machine scope",
    conditional: true,
  },
  // Dev (only in dev builds)
  {
    section: "dev",
    anchor: "dev.disableCliHookPlugin",
    title: msg`Disable CLI hook plugin (L1)`,
    description: msg`Drop L1 hook envelopes so agents fall back to L2 (OSC 9;4) without restarting.`,
    keywords: "cli hook plugin supervisor l1 l2 osc progress envelope iterm2 fallback",
    devOnly: true,
  },
];
