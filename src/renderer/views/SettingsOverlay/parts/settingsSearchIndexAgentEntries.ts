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
    description: msg`Files matching these globs are hidden from the @file mention search.`,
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
    description: msg`The cheapest model from the highest-rated provider reads a finished turn. You can choose any model.`,
    keywords: "memory model cheap capture provider selector",
  },
  {
    section: "memory",
    anchor: "memory.dreamModel",
    title: msg`Dream model`,
    description: msg`The strongest model from the highest-rated provider merges notes. You can choose any model.`,
    keywords: "memory model best dream merge provider selector",
  },
  {
    section: "memory",
    anchor: "memory.captureTiming",
    title: msg`When to capture`,
    description: msg`Done, archive, unload, and delete still capture immediately when allowed.`,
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
    description: msg`A delete never waits on a model. Text is saved first, then read later.`,
    keywords: "memory delete forget spool archive",
  },
  {
    section: "memory",
    anchor: "memory.dreamCadence",
    title: msg`Dream schedule`,
    description: msg`Merge and retire notes. Skipped when nothing new was captured.`,
    keywords: "memory dream merge daily weekly consolidate",
  },
  {
    section: "memory",
    anchor: "memory.suggestSkills",
    title: msg`Suggest skills`,
    description: msg`Repeated workflows appear in Settings → Skills for you to edit and approve.`,
    keywords: "memory skill suggestion approve workflow",
  },
  {
    section: "memory",
    anchor: "memory.suppressNative",
    title: msg`Prefer Poracode memory`,
    description: msg`Ask sessions not to write a separate provider memory on top of this one.`,
    keywords: "memory native provider suppress duplicate",
  },
  {
    section: "memory",
    anchor: "memory.syncEnabled",
    title: msg`Sync across environments`,
    description: msg`Share global and linked-project notes with paired computers and WSL. Unlinked folders stay separate.`,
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
    description: msg`Manage the MCP server configurations Poracode adds when starting supported agents. Workspace servers can be configured in each project's settings.`,
    keywords:
      "mcp model context protocol tools server stdio http sse workspace user built-in crossagent routing crossagents subagent delegate delegation guide instructions spawn agent model",
  },
  {
    section: "mcpServers",
    anchor: "mcpServers.projects",
    title: msg`Project MCP servers`,
    description: msg`Servers in a project's settings apply only to that project and override global servers with the same name. To move a global server, edit it and change its scope.`,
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
    description: msg`Saved crews: a lead and the helpers it hands work to. Pick one under Poracode in any model picker.`,
    keywords:
      "crews crew lead roles sidekick builder reviewer scout helpers crossagents fusion team",
  },

  // Browser
  {
    section: "browser",
    anchor: "browser.linkOpenTarget",
    title: msg`Open links in`,
    description: msg`Choose whether links from Poracode and browser popups stay in Poracode or open externally.`,
    keywords: "open links target app system external default browser",
    desktopOnly: true,
  },
  {
    section: "browser",
    anchor: "browser.linkPresentationMode",
    title: msg`Show opened links in`,
    description: msg`When links open in a Poracode browser tab, choose where the browser is revealed.`,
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
    description: msg`Show usage as amount used (0% to 100%) or remaining (100% to 0%).`,
    keywords:
      "remaining left used increase decrease count up down direction meter progress bar ring percentage quota",
  },
  {
    section: "usage",
    anchor: "usage.autoRefreshMinutes",
    title: msg`Default auto-refresh (minutes)`,
    description: msg`The default background refresh cadence. Providers may use a slower default unless an interval is set below. Set to 0 to turn off (manual only). The minimum interval is 2 minutes.`,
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
    description: msg`Reconstructed from local logs at public API rates — it does not reflect your real bill on subscription plans.`,
    keywords: "price spending money dollars estimate billing cost",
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
    description: msg`Drag to reorder how providers appear in the model picker.`,
    keywords:
      "reorder rearrange sort providers drag model picker sequence position model order version update upgrade outdated latest agents",
    conditional: true,
  },
  {
    section: "agentsGeneral",
    anchor: "agentsGeneral.providerOrderLock",
    title: msg`Same provider order on all machines`,
    description: msg`Keep one provider order everywhere. Turn off to arrange per machine.`,
    keywords: "machine wsl remote lock sync provider order per machine scope",
    conditional: true,
  },
  // Dev (only in dev builds)
  {
    section: "dev",
    anchor: "dev.disableCliHookPlugin",
    title: msg`Disable CLI hook plugin (L1)`,
    description: msg`Drops incoming hook envelopes on the supervisor so agents fall back to L2 (OSC 9;4 progress) without touching install or iTerm2 notifications. Takes effect on the next hook event — no restart needed.`,
    keywords: "cli hook plugin supervisor l1 l2 osc progress envelope iterm2 fallback",
    devOnly: true,
  },
];
