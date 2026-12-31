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
    section: "experimental",
    anchor: "experimental.backend",
    title: msg`Blood Backend`,
    keywords: "rust native helpers runtime",
    conditional: true,
  },
  {
    section: "experimental",
    anchor: "experimental.frontend",
    title: msg`Blood Frontend`,
    keywords: "interface runtime",
    conditional: true,
  },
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
    description: msg`Allow connections on your LAN (HTTP unless TLS or Tailscale is configured).`,
    keywords: "lan wifi subnet plaintext http security local network",
    desktopOnly: true,
  },
  // General
  {
    section: "general",
    anchor: "general.language",
    title: msg`Language`,
    description: msg`Interface display language.`,
    keywords: "locale display interface translation ui",
  },
  {
    section: "general",
    anchor: "general.commitPrLanguage",
    title: msg`Commit & PR language`,
    description: msg`Language for AI-generated commits and pull requests.`,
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
    description: msg`Follow the focused thread's project and worktree.`,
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
    description: msg`Show updates and tips below the new-thread composer.`,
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
    description: msg`Keep the system awake while selected conditions are active.`,
    keywords:
      "sleep awake wake idle power system server connection remote always computer use automation",
    desktopOnly: true,
  },
  {
    section: "general",
    anchor: "general.preventScreenLock",
    title: msg`Prevent screen lock`,
    description: msg`Keep the display awake while selected conditions are active.`,
    keywords:
      "screen lock locking unlock display monitor awake idle screensaver power computer use remote always",
    desktopOnly: true,
  },
  {
    section: "general",
    anchor: "general.closeToTray",
    title: msg`Close to tray`,
    description: msg`Keep running in the system tray when closing the window.`,
    keywords: "tray minimize background quit close window exit",
    desktopOnly: true,
  },
  {
    section: "general",
    anchor: "general.launchAtStartup",
    title: msg`Launch at startup`,
    description: msg`Start Poracode when signing in to Windows.`,
    keywords: "autostart auto start login boot sign in windows startup",
    desktopOnly: true,
    conditional: true,
  },
  {
    section: "general",
    anchor: "general.startMinimized",
    title: msg`Start minimized`,
    description: msg`Launch directly into the system tray.`,
    keywords: "minimize hidden tray background login boot windows startup",
    desktopOnly: true,
    conditional: true,
  },
  {
    section: "general",
    anchor: "general.editorLsp",
    title: msg`Editor LSP`,
    description: msg`Language server completions, types, and diagnostics.`,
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
    description: msg`Input device for voice dictation.`,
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
    description: msg`Expected language for voice dictation.`,
    keywords: "transcription dictation speech locale",
  },
  {
    section: "audio",
    anchor: "audio.voiceInputModel",
    title: msg`Voice input model`,
    description: msg`Trade speed for transcription accuracy.`,
    keywords: "whisper transcription speech model tiny base quality speed",
  },
  {
    section: "audio",
    anchor: "audio.transcriptionBackend",
    title: msg`Transcription engine`,
    description: msg`Built-in runs locally; Hex runs on the connected host.`,
    keywords: "hex transformers transcription dictation speech parakeet whisper native backend",
  },
  {
    section: "audio",
    anchor: "audio.hexModel",
    title: msg`Hex setup`,
    keywords: "hex native model install setup download prepare parakeet whisper",
    conditional: true,
  },
  {
    section: "audio",
    anchor: "audio.testDictation",
    title: msg`Test dictation`,
    description: msg`Try your current engine and model.`,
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
    title: msg`Color scheme`,
    description: msg`Match your system, or force light or dark.`,
    keywords: "mode theme light dark appearance system auto color scheme",
  },
  {
    section: "appearance",
    anchor: "appearance.theme",
    title: msg`Theme`,
    keywords: "color preset editor theme gallery swatch palette custom",
  },
  {
    section: "appearance",
    anchor: "appearance.chatWidth",
    title: msg`Chat width`,
    description: msg`Maximum width of the chat and composer column.`,
    keywords: "chat width standard wide full column layout composer",
  },
  {
    section: "appearance",
    anchor: "appearance.uiDensity",
    title: msg`UI density`,
    description: msg`Adjust spacing across panels and settings without resizing text.`,
    keywords: "density spacing compact comfortable spacious layout padding",
  },
  {
    section: "appearance",
    anchor: "appearance.interfaceContrast",
    title: msg`Contrast`,
    description: msg`Adjust border and divider contrast across the interface.`,
    keywords: "contrast borders hairline dividers visibility accessibility",
  },
  {
    section: "appearance",
    anchor: "appearance.colorfulProjectBadges",
    title: msg`Colorful project badges`,
    description: msg`Tint default project badges instead of using neutral tiles.`,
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
  {
    section: "appearance",
    anchor: "appearance.uiFont",
    title: msg`Interface & chat font`,
    description: msg`Font family and base text size for chat messages.`,
    keywords: "interface font sans geist system ui typography family",
  },
  {
    section: "appearance",
    anchor: "appearance.guiChatFontSize",
    title: msg`GUI chat font size`,
    keywords: "text size typography zoom larger smaller readability chat markdown",
  },
  {
    section: "appearance",
    anchor: "appearance.codeFont",
    title: msg`Code font`,
    description: msg`Monospace font for code blocks, inline code, and diffs.`,
    keywords: "code font monospace jetbrains fira cascadia consolas diff typography",
  },
  {
    section: "appearance",
    anchor: "appearance.codeWordWrap",
    title: msg`Word wrap`,
    description: msg`Wrap long lines in code blocks and diffs.`,
    keywords: "word wrap soft wrap long lines code blocks diffs overflow",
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
    description: msg`Open the terminal panel when running commands or creating worktrees.`,
    keywords: "auto open reveal terminal panel commands worktree automatic",
  },
  {
    section: "terminal",
    anchor: "terminal.windowsShell",
    title: msg`Terminal panel shell`,
    description: msg`Shell for interactive terminal sessions.`,
    keywords: "windows terminal shell pwsh powershell command prompt cmd version executable",
    windowsOnly: true,
    conditional: true,
  },
  {
    section: "terminal",
    anchor: "terminal.windowsInternalShell",
    title: msg`Internal commands and agents`,
    description: msg`Shell for agents, installs, and internal commands.`,
    keywords:
      "windows terminal shell internal commands agents authentication install pwsh powershell executable",
    windowsOnly: true,
    conditional: true,
  },
  {
    section: "terminal",
    anchor: "terminal.windowsShellArguments",
    title: msg`Terminal shell arguments`,
    description: msg`Extra flags passed to new terminal shells.`,
    keywords: "windows terminal shell arguments argv flags options profile logo",
    windowsOnly: true,
    conditional: true,
  },
  {
    section: "terminal",
    anchor: "terminal.collapseTerminalComposer",
    title: msg`Collapse terminal composer`,
    description: msg`Start collapsed in terminal threads and route browser picks directly to the terminal.`,
    keywords: "collapse composer terminal-native threads input minimize",
  },
  {
    section: "terminal",
    anchor: "terminal.cliPickerTarget",
    title: msg`Browser pick target (CLI threads)`,
    description: msg`Destination for browser picks when the CLI composer is expanded.`,
    keywords: "browser pick target cli element picker selection terminal",
  },
  {
    section: "terminal",
    anchor: "terminal.terminalFontFamily",
    title: msg`Terminal font face`,
    description: msg`Font family for agent and panel terminals.`,
    keywords: "font face family typeface installed monospace",
  },
  {
    section: "terminal",
    anchor: "terminal.agentTerminalFontSize",
    title: msg`Agent terminal font size`,
    description: msg`Base font size for agent terminals.`,
    keywords: "agent terminal font size text scale zoom",
  },
  {
    section: "terminal",
    anchor: "terminal.terminalPanelFontSize",
    title: msg`Terminal panel font size`,
    description: msg`Base font size for the terminal panel.`,
    keywords: "terminal panel font size text scale zoom",
  },
  {
    section: "terminal",
    anchor: "terminal.scrollSpeed",
    title: msg`Terminal scroll speed`,
    description: msg`Scrollback wheel speed multiplier.`,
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
    description: msg`Open PR links in Poracode when the repo is in your workspace.`,
    keywords: "github pull request pr link chat review open browser",
  },
  {
    section: "threads",
    anchor: "threads.showAllPermissionModes",
    title: msg`Show all permission modes`,
    description: msg`Show every provider permission mode, not just Auto and Trusted.`,
    keywords:
      "permission approval mode picker composer auto trusted bypass default accept edits read-only supervised",
  },
  {
    section: "threads",
    anchor: "threads.unloadIdleThreadsAfter",
    title: msg`Unload idle threads after`,
    description: msg`Minutes before unloading hidden idle threads (0 disables).`,
    keywords: "unload idle thread memory sweep stale resumable minutes",
  },
  {
    section: "threads",
    anchor: "threads.autoArchiveDoneAfter",
    title: msg`Auto-archive done threads after`,
    description: msg`Days before archiving untouched done threads on launch (0 disables).`,
    keywords: "auto archive done complete days cleanup launch",
  },
  {
    section: "threads",
    anchor: "threads.markDoneOnPrMerge",
    title: msg`Mark done when the pull request merges`,
    description: msg`Automatically mark worktree threads done when their PR merges.`,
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
    description: msg`Concurrent agent sessions on this host (0 = unlimited).`,
    keywords: "resource admission execution slots limit concurrency capacity host agent sessions",
  },
  {
    section: "threads",
    anchor: "threads.maxActiveTerminalShells",
    title: msg`Max active terminal shells`,
    description: msg`Concurrent terminal shells on this host (0 = unlimited).`,
    keywords: "resource admission execution slots limit concurrency capacity host terminal shells",
  },
  {
    section: "threads",
    anchor: "threads.maxActiveGenerationHelpers",
    title: msg`Max active generation helpers`,
    description: msg`Concurrent title, commit, and conflict helpers (0 = unlimited).`,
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
    description: msg`Open the PR dialog or auto-generate and create in one click.`,
    keywords: "pull request github create open dialog auto-generate",
  },
  {
    section: "git",
    anchor: "git.defaultPrAutomation",
    title: msg`Default PR automation`,
    description: msg`Default automation for new pull requests.`,
    keywords: "pull request github watch fix issues blockers merge squash default automation",
  },
  {
    section: "git",
    anchor: "git.mergeMethod",
    title: msg`Merge method`,
    description: msg`Method used for manual and automatic PR merges.`,
    keywords: "pull request github merge squash rebase automatic method",
  },

  // Worktrees
  {
    section: "worktrees",
    anchor: "worktrees.storageLocation",
    title: msg`Storage location`,
    description: msg`One global folder, or nested inside each project at .poracode/worktrees.`,
    keywords: "worktree storage mode global per-project nested location",
  },
  {
    section: "worktrees",
    anchor: "worktrees.baseFolder",
    title: msg`Base folder`,
    description: msg`Global folder for worktrees (a Dev Drive speeds up builds).`,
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

  // Privacy & Notifications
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
    description: msg`Alert when a thread status changes.`,
    keywords: "alerts toggle on off",
  },
  {
    section: "notifications",
    anchor: "notifications.playNotificationSound",
    title: msg`Play notification sound`,
    description: msg`Play a chime with notifications.`,
    keywords: "audio chime beep mute",
    conditional: true,
  },
  {
    section: "notifications",
    anchor: "notifications.showNotifications",
    title: msg`Show notifications`,
    description: msg`When to display in-app toasts.`,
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
    description: msg`Notify from terminal OSC fallback when no CLI hook plugin is installed.`,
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
