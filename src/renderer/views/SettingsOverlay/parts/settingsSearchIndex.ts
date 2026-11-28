import { msg } from "@lingui/core/macro";
import type { MessageDescriptor } from "@lingui/core";
import type { SettingsSection } from "./types";
import { createSearchQuery, scoreSearchFields } from "@/shared/searchMatching";

/**
 * Static index of individual settings, powering the sidebar's "Search settings"
 * search (see {@link ./SettingsSidebar}). A static index is required because
 * only the active section component is mounted at a time, so there is no live
 * DOM of other sections to scan.
 *
 * i18n: `title`/`description` are module-level `msg` descriptors whose source
 * text is byte-identical to the existing `t`/`<Trans>` string in the section
 * component, so Lingui reuses the existing catalog translation — no new strings.
 * `settingsSearchIndex.test.ts` asserts every one resolves to a real catalog
 * entry, so a typo fails loudly instead of silently shipping an English string.
 * Descriptions that key with JSX placeholders (`<0>…</0>`) or interpolation
 * (`&nbsp;`, `${…}`, platform ternaries) cannot be reused as a flat literal, so
 * those omit `description` and rely on `keywords` (plain English, never rendered
 * or translated — a search-only recall aid).
 *
 * `anchor` must match the `anchorId` / `data-settings-anchor` on the rendered
 * row so the search can scroll to and highlight it.
 */
export interface SettingsSearchEntry {
  section: SettingsSection;
  /** Stable unique id; must match the row's `anchorId`/`data-settings-anchor`. */
  anchor: string;
  title: MessageDescriptor;
  /** Omitted when the source string can't be reused as a flat literal. */
  description?: MessageDescriptor;
  /** Plain-English search-only synonyms; never rendered or translated. */
  keywords?: string;
  /** Only offered in dev builds (mirrors the sidebar's `isDevApp()` gate). */
  devOnly?: boolean;
  /** Only rendered in the desktop app, not remote/PWA sessions. */
  desktopOnly?: boolean;
  /** Renders only in the native Windows desktop app. */
  windowsOnly?: boolean;
  /** Renders only under a runtime/platform condition; the drift test skips it. */
  conditional?: boolean;
}

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
  // General
  {
    section: "general",
    anchor: "general.language",
    title: msg`Language`,
    description: msg`Choose the display language for Poracode's interface.`,
    keywords: "locale display interface translation ui",
  },
  {
    section: "general",
    anchor: "general.commitPrLanguage",
    title: msg`Commit & PR language`,
    description: msg`Language for AI-generated commit messages and pull request summaries. Thread titles always follow the app language.`,
    keywords: "git commit message pull request summary ai",
  },
  {
    section: "general",
    anchor: "general.defaultNewThread",
    title: msg`Default new thread`,
    description: msg`Open new threads as a full page or a side-by-side panel.`,
    keywords: "thread mode full page panel side-by-side layout",
    desktopOnly: true,
  },
  {
    section: "general",
    anchor: "general.homeScope",
    title: msg`Home scope`,
    description: msg`Show a projectless Home scope for OS-level agent sessions.`,
    keywords: "projectless os-level agent session global",
    desktopOnly: true,
  },
  {
    section: "general",
    anchor: "general.newsLine",
    title: msg`News line`,
    description: msg`Show updates, tips, and community links below the new-thread composer.`,
    keywords: "news changelog updates tips promotion github star x twitter follow ticker",
  },
  {
    section: "general",
    anchor: "general.newsLineActivity",
    title: msg`Activity highlights`,
    description: msg`Include your streaks, prompt counts, and usage limits in the news line.`,
    keywords: "news insights stats streak prompts usage limits personal",
    conditional: true,
  },
  {
    section: "general",
    anchor: "general.sidebarShortcuts",
    title: msg`Sidebar shortcuts`,
    description: msg`Choose which shortcuts appear in the sidebar footer.`,
    keywords:
      "sidebar footer navigation menu pull requests github actions workflow schedules automation shortcut",
    desktopOnly: true,
  },
  {
    section: "general",
    anchor: "general.preventSleep",
    title: msg`Prevent system sleep`,
    description: msg`Keep the system awake while any selected condition applies. Working includes Computer Use threads. The display can still turn off.`,
    keywords:
      "sleep awake wake idle power system server connection remote always computer use automation",
    desktopOnly: true,
  },
  {
    section: "general",
    anchor: "general.preventScreenLock",
    title: msg`Prevent screen lock`,
    description: msg`Keep the display on while any selected condition applies, so the screen does not lock from inactivity. Manual locking, closing the lid, and enforced lock policies still apply.`,
    keywords:
      "screen lock locking unlock display monitor awake idle screensaver power computer use remote always",
    desktopOnly: true,
  },
  {
    section: "general",
    anchor: "general.closeToTray",
    title: msg`Close to tray`,
    description: msg`When you close the window, keep Poracode running in the system tray. Disable to quit on close.`,
    keywords: "tray minimize background quit close window exit",
    desktopOnly: true,
  },
  {
    section: "general",
    anchor: "general.launchAtStartup",
    title: msg`Launch at startup`,
    description: msg`Launch Poracode automatically when you sign in to Windows.`,
    keywords: "autostart auto start login boot sign in windows startup",
    desktopOnly: true,
    conditional: true,
  },
  {
    section: "general",
    anchor: "general.startMinimized",
    title: msg`Start minimized`,
    description: msg`Keep Poracode in the system tray when it launches at startup.`,
    keywords: "minimize hidden tray background login boot windows startup",
    desktopOnly: true,
    conditional: true,
  },
  {
    section: "general",
    anchor: "general.editorLsp",
    title: msg`Editor LSP`,
    description: msg`Enable language server support for type checking, completions, and diagnostics. Requires a language server installed.`,
    keywords: "language server protocol type checking completion diagnostics intellisense",
    desktopOnly: true,
  },

  // Audio
  {
    section: "audio",
    anchor: "audio.showVoiceInputButton",
    title: msg`Show voice input button`,
    description: msg`Show the microphone button in the composer.`,
    keywords: "mic microphone dictation speech composer",
  },
  {
    section: "audio",
    anchor: "audio.microphoneDevice",
    title: msg`Microphone`,
    description: msg`Device used by the composer voice input button.`,
    keywords: "mic input device audio source",
  },
  {
    section: "audio",
    anchor: "audio.testMicrophone",
    title: msg`Test microphone`,
    description: msg`Check the live input level from the selected device.`,
    keywords: "mic check level meter input test",
  },
  {
    section: "audio",
    anchor: "audio.voiceInputLanguage",
    title: msg`Voice input language`,
    description: msg`Language the speech model should expect when transcribing composer dictation.`,
    keywords: "transcription dictation speech locale",
  },
  {
    section: "audio",
    anchor: "audio.voiceInputModel",
    title: msg`Voice input model`,
    description: msg`Fastest uses Whisper tiny; Better uses Whisper base.`,
    keywords: "whisper transcription speech model tiny base quality speed",
  },
  {
    section: "audio",
    anchor: "audio.transcriptionBackend",
    title: msg`Transcription engine`,
    description: msg`Built-in runs on this device. Hex uses a native engine on the connected host.`,
    keywords: "hex transformers transcription dictation speech parakeet whisper native backend",
  },
  {
    section: "audio",
    anchor: "audio.hexModel",
    title: msg`Hex setup`,
    description: msg`Models available on the connected host for the selected language.`,
    keywords: "hex native model install setup download prepare parakeet whisper",
    conditional: true,
  },
  {
    section: "audio",
    anchor: "audio.testDictation",
    title: msg`Test dictation`,
    description: msg`Use the microphone to try your selected engine and model.`,
    keywords: "audio speech microphone test transcription preview",
  },
  {
    section: "audio",
    anchor: "audio.useWebGpu",
    title: msg`Use WebGPU acceleration`,
    description: msg`Run local transcription on the GPU when available.`,
    keywords: "gpu acceleration hardware transcription performance",
  },

  // Appearance
  {
    section: "appearance",
    anchor: "appearance.mode",
    title: msg`Mode`,
    description: msg`Match your system, or force light or dark.`,
    keywords: "theme light dark appearance system auto color scheme",
  },
  {
    section: "appearance",
    anchor: "appearance.theme",
    title: msg`Theme`,
    description: msg`Popular editor themes adapted to Poracode. Each follows the light or dark mode above.`,
    keywords: "color preset editor theme gallery swatch palette",
  },
  {
    section: "appearance",
    anchor: "appearance.guiChatFontSize",
    title: msg`GUI chat font size`,
    keywords: "text size typography zoom larger smaller readability chat markdown",
  },
  {
    section: "appearance",
    anchor: "appearance.translucentSidebar",
    title: msg`Translucent sidebar`,
    keywords: "transparency blur vibrancy acrylic glass frosted material translucent",
    desktopOnly: true,
  },
  {
    section: "appearance",
    anchor: "appearance.sidebarFrosting",
    title: msg`Sidebar frosting`,
    keywords: "tint glass blur opacity translucency slider acrylic vibrancy",
    desktopOnly: true,
    conditional: true,
  },

  // Terminal
  {
    section: "terminal",
    anchor: "terminal.terminalPosition",
    title: msg`Terminal position`,
    description: msg`Where the terminal panel appears.`,
    keywords: "terminal panel location placement layout bottom right",
    desktopOnly: true,
  },
  {
    section: "terminal",
    anchor: "terminal.autoShowTerminalPanel",
    title: msg`Auto-show terminal panel`,
    description: msg`Automatically show the terminal panel when running commands or creating worktrees.`,
    keywords: "auto open reveal terminal panel commands worktree automatic",
    desktopOnly: true,
  },
  {
    section: "terminal",
    anchor: "terminal.windowsShell",
    title: msg`Terminal panel shell`,
    description: msg`Used for new interactive Terminal-panel sessions.`,
    keywords: "windows terminal shell pwsh powershell command prompt cmd version executable",
    desktopOnly: true,
    windowsOnly: true,
    conditional: true,
  },
  {
    section: "terminal",
    anchor: "terminal.windowsInternalShell",
    title: msg`Internal commands and agents`,
    description: msg`Used for agents, authentication, installs, and Poracode's internal commands.`,
    keywords:
      "windows terminal shell internal commands agents authentication install pwsh powershell executable",
    desktopOnly: true,
    windowsOnly: true,
    conditional: true,
  },
  {
    section: "terminal",
    anchor: "terminal.windowsShellArguments",
    title: msg`Terminal shell arguments`,
    description: msg`Additional arguments passed to each new Terminal-panel shell. Quote values containing spaces.`,
    keywords: "windows terminal shell arguments argv flags options profile logo",
    desktopOnly: true,
    windowsOnly: true,
    conditional: true,
  },
  {
    section: "terminal",
    anchor: "terminal.collapseTerminalComposer",
    title: msg`Collapse terminal composer`,
    description: msg`Start the composer collapsed in terminal-native threads. A collapsed composer routes browser element picks straight to the terminal.`,
    keywords: "collapse composer terminal-native threads input minimize",
    desktopOnly: true,
  },
  {
    section: "terminal",
    anchor: "terminal.cliPickerTarget",
    title: msg`Browser pick target (CLI threads)`,
    description: msg`Where a browser element-picker selection goes in terminal-native threads. A collapsed composer always routes to the terminal.`,
    keywords: "browser pick target cli element picker selection terminal",
    desktopOnly: true,
  },
  {
    section: "terminal",
    anchor: "terminal.terminalFontFamily",
    title: msg`Terminal font face`,
    description: msg`Font for agent terminals and the terminal panel. Missing fonts use the default.`,
    keywords: "font face family typeface installed monospace",
  },
  {
    section: "terminal",
    anchor: "terminal.agentTerminalFontSize",
    title: msg`Agent terminal font size`,
    description: msg`Base font size for agent terminals. Auto-shrinks in narrow or short panes.`,
    keywords: "agent terminal font size text scale zoom",
  },
  {
    section: "terminal",
    anchor: "terminal.terminalPanelFontSize",
    title: msg`Terminal panel font size`,
    description: msg`Base font size for the terminal panel. Auto-shrinks in narrow or short panes.`,
    keywords: "terminal panel font size text scale zoom",
  },
  {
    section: "terminal",
    anchor: "terminal.scrollSpeed",
    title: msg`Terminal scroll speed`,
    description: msg`Scroll speed multiplier for the terminal scrollback buffer.`,
    keywords: "scroll speed multiplier wheel scrollback terminal",
  },

  // Threads
  {
    section: "threads",
    anchor: "threads.followUpBehavior",
    title: msg`Follow-up behavior`,
    keywords:
      "chat message agent working steer queue follow-up current response next response shortcut ctrl enter cmd enter",
  },
  {
    section: "threads",
    anchor: "threads.unloadIdleThreadsAfter",
    title: msg`Unload idle threads after`,
    description: msg`Hidden resumable threads are swept every 5 minutes and unloaded after this idle age.`,
    keywords: "unload idle thread memory sweep stale resumable minutes",
    desktopOnly: true,
  },
  {
    section: "threads",
    anchor: "threads.autoArchiveDoneAfter",
    title: msg`Auto-archive done threads after`,
    description: msg`Threads marked done that have not been touched for this many days are archived automatically on app launch. Set to 0 to disable.`,
    keywords: "auto archive done complete days cleanup launch",
    // A remote client shows the row only when its host's settings carry the key,
    // which search cannot test; it stays reachable from the page itself.
    desktopOnly: true,
  },
  {
    section: "threads",
    anchor: "threads.markDoneOnPrMerge",
    title: msg`Mark done when the pull request merges`,
    description: msg`Worktree threads are marked done as soon as Poracode sees their pull request merge. Threads mid-turn wait until the turn finishes.`,
    keywords: "done pr pull request merged auto complete worktree sidebar",
    desktopOnly: true,
  },
  {
    section: "threads",
    anchor: "threads.defaultThreadRemoval",
    title: msg`Default thread removal`,
    description: msg`Action for the quick-remove button on sidebar threads.`,
    keywords: "default thread removal delete archive quick remove sidebar",
    desktopOnly: true,
  },
  {
    section: "threads",
    anchor: "threads.confirmThreadDelete",
    title: msg`Confirm before deleting threads`,
    description: msg`Show a confirmation before permanently deleting a thread.`,
    keywords: "confirm delete thread worktree remove ask warning",
    desktopOnly: true,
  },
  {
    section: "threads",
    anchor: "threads.maxActiveAgentSessions",
    title: msg`Max active agent sessions`,
    description: msg`Bounds how many agent sessions can run at once on this host. Counts logical execution slots, not OS processes or memory. 0 means unlimited.`,
    keywords: "resource admission execution slots limit concurrency capacity host agent sessions",
    desktopOnly: true,
  },
  {
    section: "threads",
    anchor: "threads.maxActiveTerminalShells",
    title: msg`Max active terminal shells`,
    description: msg`Bounds how many terminal shells can run at once on this host. Counts logical execution slots, not OS processes or memory. 0 means unlimited.`,
    keywords: "resource admission execution slots limit concurrency capacity host terminal shells",
    desktopOnly: true,
  },
  {
    section: "threads",
    anchor: "threads.maxActiveGenerationHelpers",
    title: msg`Max active generation helpers`,
    description: msg`Bounds how many short-lived generation helpers (thread titles, commit messages, conflict resolution) can run at once on this host. Counts logical execution slots, not OS processes or memory. 0 means unlimited.`,
    keywords:
      "resource admission execution slots limit concurrency capacity host generation helpers titles commits conflict resolution",
    desktopOnly: true,
  },

  // Git
  {
    section: "git",
    anchor: "git.gitReviewMode",
    title: msg`Git review mode`,
    description: msg`Open git review as a right-side panel or a full page.`,
    keywords: "diff code review panel page layout",
    desktopOnly: true,
  },
  {
    section: "git",
    anchor: "git.defaultCreatePrAction",
    title: msg`Default Create PR action`,
    description: msg`What the Create PR button does by default: open a dialog to edit the title and description first, or auto-generate them and create the PR in one click. You can also switch this from the button's menu.`,
    keywords: "pull request github create open dialog auto-generate",
  },
  {
    section: "git",
    anchor: "git.defaultPrAutomation",
    title: msg`Default PR automation`,
    description: msg`Choose what Poracode does for new pull requests: nothing, fix merge blockers, or fix and merge.`,
    keywords: "pull request github watch fix issues blockers merge squash default automation",
  },
  {
    section: "git",
    anchor: "git.mergeMethod",
    title: msg`Merge method`,
    description: msg`Choose how Poracode performs manual merges and automatic PR merges.`,
    keywords: "pull request github merge squash rebase automatic method",
  },

  // Worktrees
  {
    section: "worktrees",
    anchor: "worktrees.storageLocation",
    title: msg`Storage location`,
    description: msg`Use one global folder, or nest worktrees inside each project at .poracode/worktrees.`,
    keywords: "worktree storage mode global per-project nested location",
  },
  {
    section: "worktrees",
    anchor: "worktrees.baseFolder",
    title: msg`Base folder`,
    description: msg`Folder that holds all worktrees. Tip: a Dev Drive here speeds up builds.`,
    keywords: "worktree base folder directory path root dev drive global",
    conditional: true,
  },
  {
    section: "worktrees",
    anchor: "worktrees.wslBaseFolder",
    title: msg`WSL base folder`,
    description: msg`Worktree root for WSL projects (a Linux path).`,
    keywords: "wsl linux worktree base folder directory path root",
    conditional: true,
  },

  // Notifications
  {
    section: "privacy",
    anchor: "privacy.productAnalytics",
    title: msg`Product analytics`,
    description: msg`Send feature-use events and a random installation ID to PostHog.`,
    keywords: "telemetry posthog tracking opt in opt out usage data install id",
    desktopOnly: true,
  },
  {
    section: "privacy",
    anchor: "privacy.crashReports",
    title: msg`Crash reports`,
    description: msg`Send scrubbed crash diagnostics to Sentry.`,
    keywords: "telemetry sentry diagnostics opt in opt out",
    desktopOnly: true,
  },
  {
    section: "privacy",
    anchor: "privacy.nativeCrashDumps",
    title: msg`Include native crash dumps`,
    description: msg`Sends memory snapshots to Sentry that may contain sensitive data.`,
    keywords: "native crash dump minidump memory snapshot sentry diagnostics sensitive",
    desktopOnly: true,
  },
  {
    section: "notifications",
    anchor: "notifications.enableNotifications",
    title: msg`Enable notifications`,
    description: msg`Show notifications when thread status changes.`,
    keywords: "alerts toggle on off",
  },
  {
    section: "notifications",
    anchor: "notifications.playNotificationSound",
    title: msg`Play notification sound`,
    description: msg`Play a sound when a notification is shown.`,
    keywords: "audio chime beep mute",
    conditional: true,
  },
  {
    section: "notifications",
    anchor: "notifications.showNotifications",
    title: msg`Show notifications`,
    description: msg`When to display in-app toasts for visible threads.`,
    keywords: "toast filter unfocused always when display",
    conditional: true,
  },
  {
    section: "notifications",
    anchor: "notifications.notifyDone",
    title: msg`Done`,
    description: msg`Thread finished or waiting for your input.`,
    keywords: "complete finished notify me about thread",
    conditional: true,
  },
  {
    section: "notifications",
    anchor: "notifications.notifyNeedsAttention",
    title: msg`Needs Attention`,
    description: msg`Approval or reply required from you.`,
    keywords: "approval reply required input notify me about",
    conditional: true,
  },
  {
    section: "notifications",
    anchor: "notifications.notifyError",
    title: msg`Error`,
    description: msg`Agent encountered an error.`,
    keywords: "failure failed problem notify me about agent",
    conditional: true,
  },
  {
    section: "notifications",
    anchor: "notifications.notifyL2Cli",
    title: msg`Notify for L2 CLI threads`,
    keywords: "terminal osc fallback hook plugin suppress cli l2",
    desktopOnly: true,
    conditional: true,
  },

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

export interface SettingsSearchResult {
  section: SettingsSection;
  anchor: string;
  /** Localized setting title (always shown). */
  title: string;
  /**
   * Truncated localized description to show as the matched-text line, set only
   * when the match was in the description/keywords (not the title). Mirrors the
   * target UX where a description-only hit surfaces the description snippet.
   */
  snippet: string | null;
  /** Transient relevance score shared with the unified palette. */
  score?: number;
}

type Translate = (descriptor: MessageDescriptor) => string;

const SNIPPET_MAX = 64;

function truncate(text: string, max = SNIPPET_MAX): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}…`;
}

export function isSettingsSearchEntryAvailable(
  entry: SettingsSearchEntry,
  options?: { devMode?: boolean; remoteSession?: boolean; windows?: boolean },
): boolean {
  return (
    (!entry.devOnly || Boolean(options?.devMode)) &&
    (!entry.desktopOnly || !options?.remoteSession) &&
    (!entry.windowsOnly || Boolean(options?.windows))
  );
}

/**
 * Match `query` against the index. Every whitespace-delimited term must match
 * the localized title, description, or English `keywords`. Returns `[]` for a
 * blank query.
 */
export function searchSettings(
  query: string,
  t: Translate,
  opts?: {
    devMode?: boolean;
    remoteSession?: boolean;
    windows?: boolean;
    index?: readonly SettingsSearchEntry[];
  },
): SettingsSearchResult[] {
  const search = createSearchQuery(query);
  if (search.terms.length === 0) return [];
  const index = opts?.index ?? SETTINGS_SEARCH_INDEX;
  const results: SettingsSearchResult[] = [];
  for (const entry of index) {
    if (!isSettingsSearchEntryAvailable(entry, opts)) continue;
    const title = t(entry.title);
    const description = entry.description ? t(entry.description) : "";
    const titleField = { text: title, fuzzy: true };
    const score = scoreSearchFields(
      [titleField, { text: description, weight: 0.4 }, { text: entry.keywords ?? "", weight: 0.4 }],
      search,
    );
    if (score === null) continue;
    const titleMatch = scoreSearchFields([titleField], search) !== null;
    results.push({
      section: entry.section,
      anchor: entry.anchor,
      title,
      snippet: titleMatch || description === "" ? null : truncate(description),
      score,
    });
  }
  return results.toSorted((a, b) => (b.score ?? 0) - (a.score ?? 0));
}
