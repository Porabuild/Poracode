import { msg } from "@lingui/core/macro";
import type { MessageDescriptor } from "@lingui/core";
import type { SettingsSection } from "./types";
import { createSearchQuery, scoreSearchFields } from "@/shared/searchMatching";
import { AGENT_SETTINGS_SEARCH_ENTRIES } from "./settingsSearchIndexAgentEntries";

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
  /** Renders only when the local app or a paired host runs on Windows. */
  windowsOnly?: boolean;
  /** Renders only under a runtime/platform condition; the drift test skips it. */
  conditional?: boolean;
}

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
  {
    section: "remoteAccess",
    anchor: "remoteAccess.enabled",
    title: msg`Remote Access`,
    keywords: "pair devices phone browser connection enable",
    desktopOnly: true,
  },
  {
    section: "remoteAccess",
    anchor: "remoteAccess.lan",
    title: msg`Local network access`,
    description: msg`Allow connections on your local network. HTTP connections can be read by others on the network. Use only on trusted networks or configure HTTPS.`,
    keywords: "lan wifi subnet plaintext http security",
    desktopOnly: true,
  },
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
  },
  {
    section: "general",
    anchor: "general.rightPanelFollowsThread",
    title: msg`Sync right panel to active thread`,
    description: msg`Update the right panel to follow the focused thread's project and worktree. Turn off to keep the panel detached.`,
    keywords: "right panel sidebar lock unlock detached follow active thread sync project worktree",
    conditional: true,
  },
  {
    section: "general",
    anchor: "general.homeScope",
    title: msg`Home scope`,
    description: msg`Show a projectless Home scope for OS-level agent sessions.`,
    keywords: "projectless os-level agent session global",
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
    anchor: "appearance.colorfulProjectBadges",
    title: msg`Colorful project badges`,
    description: msg`Use distinct colors for default project letter badges instead of neutral tiles.`,
    keywords: "project icon avatar badge monogram letter color colorful tint neutral sidebar",
  },
  {
    section: "appearance",
    anchor: "appearance.translucentSidebar",
    title: msg`Translucent sidebar`,
    keywords: "transparency blur vibrancy acrylic glass frosted material translucent",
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
  },
  {
    section: "terminal",
    anchor: "terminal.autoShowTerminalPanel",
    title: msg`Auto-show terminal panel`,
    description: msg`Automatically show the terminal panel when running commands or creating worktrees.`,
    keywords: "auto open reveal terminal panel commands worktree automatic",
  },
  {
    section: "terminal",
    anchor: "terminal.windowsShell",
    title: msg`Terminal panel shell`,
    description: msg`Used for new interactive Terminal-panel sessions.`,
    keywords: "windows terminal shell pwsh powershell command prompt cmd version executable",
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
    windowsOnly: true,
    conditional: true,
  },
  {
    section: "terminal",
    anchor: "terminal.windowsShellArguments",
    title: msg`Terminal shell arguments`,
    description: msg`Additional arguments passed to each new Terminal-panel shell. Quote values containing spaces.`,
    keywords: "windows terminal shell arguments argv flags options profile logo",
    windowsOnly: true,
    conditional: true,
  },
  {
    section: "terminal",
    anchor: "terminal.collapseTerminalComposer",
    title: msg`Collapse terminal composer`,
    description: msg`Start the composer collapsed in terminal-native threads. A collapsed composer routes browser element picks straight to the terminal.`,
    keywords: "collapse composer terminal-native threads input minimize",
  },
  {
    section: "terminal",
    anchor: "terminal.cliPickerTarget",
    title: msg`Browser pick target (CLI threads)`,
    description: msg`Where a browser element-picker selection goes in terminal-native threads. A collapsed composer always routes to the terminal.`,
    keywords: "browser pick target cli element picker selection terminal",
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
    anchor: "threads.openChatPullRequests",
    title: msg`Open GitHub pull requests in Poracode`,
    description: msg`Chat links open in the review view when the repository is in your workspace.`,
    keywords: "github pull request pr link chat review open browser",
  },
  {
    section: "threads",
    anchor: "threads.showAllPermissionModes",
    title: msg`Show all permission modes`,
    description: msg`Permission pickers show every agent mode instead of only Auto and Trusted.`,
    keywords:
      "permission approval mode picker composer auto trusted bypass default accept edits read-only supervised",
  },
  {
    section: "threads",
    anchor: "threads.unloadIdleThreadsAfter",
    title: msg`Unload idle threads after`,
    description: msg`Hidden resumable threads are swept every 5 minutes and unloaded after this idle age.`,
    keywords: "unload idle thread memory sweep stale resumable minutes",
  },
  {
    section: "threads",
    anchor: "threads.autoArchiveDoneAfter",
    title: msg`Auto-archive done threads after`,
    description: msg`Threads marked done that have not been touched for this many days are archived automatically on app launch. Set to 0 to disable.`,
    keywords: "auto archive done complete days cleanup launch",
  },
  {
    section: "threads",
    anchor: "threads.markDoneOnPrMerge",
    title: msg`Mark done when the pull request merges`,
    description: msg`Worktree threads are marked done as soon as Poracode sees their pull request merge. Threads mid-turn wait until the turn finishes.`,
    keywords: "done pr pull request merged auto complete worktree sidebar",
  },
  {
    section: "threads",
    anchor: "threads.defaultThreadRemoval",
    title: msg`Default thread removal`,
    description: msg`Action for the quick-remove button on sidebar threads.`,
    keywords: "default thread removal delete archive quick remove sidebar",
  },
  {
    section: "threads",
    anchor: "threads.confirmThreadDelete",
    title: msg`Confirm before deleting threads`,
    description: msg`Show a confirmation before permanently deleting a thread.`,
    keywords: "confirm delete thread worktree remove ask warning",
  },
  {
    section: "threads",
    anchor: "threads.maxActiveAgentSessions",
    title: msg`Max active agent sessions`,
    description: msg`Bounds how many agent sessions can run at once on this host. Counts logical execution slots, not OS processes or memory. 0 means unlimited.`,
    keywords: "resource admission execution slots limit concurrency capacity host agent sessions",
  },
  {
    section: "threads",
    anchor: "threads.maxActiveTerminalShells",
    title: msg`Max active terminal shells`,
    description: msg`Bounds how many terminal shells can run at once on this host. Counts logical execution slots, not OS processes or memory. 0 means unlimited.`,
    keywords: "resource admission execution slots limit concurrency capacity host terminal shells",
  },
  {
    section: "threads",
    anchor: "threads.maxActiveGenerationHelpers",
    title: msg`Max active generation helpers`,
    description: msg`Bounds how many short-lived generation helpers (thread titles, commit messages, conflict resolution) can run at once on this host. Counts logical execution slots, not OS processes or memory. 0 means unlimited.`,
    keywords:
      "resource admission execution slots limit concurrency capacity host generation helpers titles commits conflict resolution",
  },

  // Git
  {
    section: "git",
    anchor: "git.gitReviewMode",
    title: msg`Git review mode`,
    description: msg`Open git review as a right-side panel or a full page.`,
    keywords: "diff code review panel page layout",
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
    conditional: true,
  },

  ...AGENT_SETTINGS_SEARCH_ENTRIES,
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
