export const productionRoots = [
  "src/main/",
  "src/backend/",
  "src/host/",
  "src/preload/",
  "src/renderer/",
  "src/shared/",
  "src/supervisor/",
  "src/server/",
  "chrome-extension/",
];

export const functionalAreas = [
  {
    id: "tool-headings",
    title: "Shared tool headings and provider-owned display namespaces",
    patterns: [
      /toolPresentation/i,
      /workflow(Presentation|Registration)/i,
      /runtime(ItemPresentation|PresentationReads|HeaderInput)/i,
    ],
    automated: ["baseline", "tool-headings"],
    manual: [],
  },
  {
    id: "shared-memory",
    title: "Opt-in memory capture, recall, settings, and environment sync",
    patterns: [
      /^src\/host\/memory\//,
      /memory(Store|DeleteHook|Sync|Settings|CatalogDialog|AddMenu|SkillSuggestions|ModelChoice)/i,
    ],
    automated: ["baseline", "settings"],
    manual: ["changed-surface", "ipc-roundtrip", "provider-live", "remote-client"],
  },
  {
    id: "local-ports",
    title: "Local listening ports and desktop port action menus",
    patterns: [/localPorts/i, /PortsPanel/],
    automated: ["baseline"],
    manual: ["changed-surface", "ipc-roundtrip", "visual-a11y"],
  },
  {
    id: "feedback",
    title: "Sidebar feedback modal and public website form",
    patterns: [
      /FeedbackDialog/,
      /FeedbackAttachments/,
      /feedbackDraftStore/,
      /feedbackClient/,
      /SidebarFooterNav/,
    ],
    automated: ["baseline"],
    manual: ["changed-surface"],
  },
  {
    id: "agent-vision",
    title: "Thread Info preview of browser and computer activity",
    patterns: [/agentVision/i],
    automated: ["baseline"],
    manual: ["changed-surface"],
  },
  {
    id: "thread-forks",
    title: "Completed-turn conversation forks and source navigation",
    patterns: [/threadFork/i, /ThreadFork/],
    automated: ["baseline"],
    manual: ["thread-forks", "provider-live", "remote-client"],
  },
  {
    id: "inline-visuals",
    title: "App-native visual data, sandboxed HTML pages, and source fallback",
    patterns: [
      /inlineVisual/i,
      /nativeVisual/i,
      /htmlVisual/i,
      /VisualSource/,
      /mcpAppResource/i,
      /mcpAppResult/,
    ],
    automated: ["baseline"],
    manual: ["changed-surface"],
  },
  {
    id: "mcp-apps",
    title: "Interactive MCP Apps in chat",
    patterns: [
      /mcpApps/i,
      /McpApp(Session|Card|Presentation|View)/,
      /mcpAppSandbox/i,
      /mcpAppBridge/,
    ],
    automated: ["baseline"],
    manual: ["changed-surface", "ipc-roundtrip", "provider-live", "remote-client"],
  },
  {
    id: "device-workspace",
    title: "Host-managed iOS Simulator and Android Emulator workspace",
    patterns: [/\/devices\//, /deviceWorkspace/i, /appControlsMcp\/deviceProof/],
    automated: ["baseline"],
    manual: ["device-workspace", "changed-surface", "visual-a11y"],
  },
  {
    id: "renderer-styles",
    title: "Shared and component renderer styles",
    patterns: [/^src\/renderer\/.*\.css$/],
    automated: ["baseline"],
    manual: ["changed-surface"],
  },
  {
    id: "delegated-agent-recovery",
    title: "Delegated-agent host restart and remote snapshot recovery",
    patterns: [
      /delegatedAgent/i,
      /staleSubAgents/,
      /resetThreadProjection/,
      /toolCallClassification/,
    ],
    automated: ["baseline"],
    manual: ["delegated-agent-recovery"],
  },
  {
    id: "remote-provider-usage",
    title: "Host-scoped provider usage and live remote refresh",
    patterns: [/hostUsage/i, /HostUsageSettings/, /parts\/UsageSettings/],
    automated: ["baseline", "settings"],
    manual: ["remote-usage"],
  },
  {
    id: "live-voice",
    title: "Subscription live voice, microphone ownership, WebRTC, and transcripts",
    patterns: [
      /liveVoice/i,
      /LiveVoiceControls/,
      /ThreadDraftComposerArea/,
      /composer\/useAttachments/,
    ],
    automated: ["baseline"],
    manual: ["live-voice", "provider-live", "ipc-roundtrip", "changed-surface"],
  },
  {
    id: "desktop-shell",
    title: "Electron lifecycle and renderer shell",
    patterns: [/^src\/main\//, /^src\/preload\//, /^src\/renderer\/(app|main|devBridge)\./],
    automated: ["baseline"],
    manual: [],
  },
  {
    id: "ipc-contracts",
    title: "Preload bridge and IPC contracts",
    patterns: [/^src\/(main\/ipc|preload|shared\/ipc)/, /ipcHandlers/],
    automated: ["baseline"],
    manual: ["ipc-roundtrip"],
  },
  {
    id: "projects-worktrees",
    title: "Projects, workspace selection, and worktrees",
    patterns: [/project/i, /worktree/i, /Sidebar/],
    automated: ["baseline"],
    manual: ["project-mutations"],
  },
  {
    id: "providers-models",
    title: "Provider discovery, model selection, and provider plugins",
    patterns: [
      /agents\/devin\//i,
      /agents\/commandcode\//i,
      /agents\/deepseek\//i,
      /modelProviders/i,
      /providers?\//i,
      /agents\/registry/i,
      /agentRegistry/i,
      /ProviderModelMenu/,
    ],
    automated: ["baseline"],
    manual: ["provider-live"],
  },
  {
    id: "session-actions",
    title: "Live structured session actions and provider control ownership",
    patterns: [
      /sessionActions/i,
      /sessionAction/i,
      /providerSessionControls/i,
      /providers\/devin\/liveSessionControls/i,
      /providers\/devin\/sessionOwnership/i,
    ],
    automated: ["baseline"],
    manual: ["ipc-roundtrip", "provider-live", "changed-surface", "remote-client"],
  },
  {
    id: "threads-chat",
    title: "Thread draft, composer, chat, history, and runtime requests",
    patterns: [
      /thread/i,
      /ChatPane/,
      /composer/i,
      /runtimeEvent/i,
      /toolPresentation/i,
      /runtime(ItemPresentation|PresentationReads|HeaderInput)/i,
      /session/i,
      /agents\/acp\/canonicalMapping\//,
    ],
    automated: ["baseline", "everything-search"],
    manual: ["provider-live", "runtime-requests"],
  },
  {
    id: "follow-up-queue",
    title: "GUI follow-up queue, steering choice, and queue controls",
    patterns: [/followUpQueue/i, /FollowUpQueue/, /threadComposerSubmit/],
    automated: ["baseline", "everything-search", "settings"],
    manual: ["ipc-roundtrip", "provider-live", "runtime-requests"],
  },
  {
    id: "everything-search",
    title: "Unified search, saved messages, keyboard navigation, and file discovery",
    patterns: [
      /commands\//,
      /EverythingSearch/,
      /everythingSearch/,
      /searchMatching/,
      /ProjectSearchIndex/,
      /[Cc]onversationSearch/,
    ],
    automated: ["everything-search"],
    manual: [],
  },
  {
    id: "terminal-pty",
    title: "Terminal presentation, global home terminal, and PTY lifecycle",
    patterns: [/terminal/i, /pty/i, /osc/i],
    automated: ["baseline"],
    manual: ["terminal-pty"],
  },
  {
    id: "git-review",
    title: "Git status, staging, review, conflicts, and pull requests",
    patterns: [
      /git/i,
      /PrReview/i,
      /forge/i,
      /prWatch/i,
      /PullRequestsView/,
      /mergeConflict/i,
      /MobileWorkspacePage/,
      /components\/media\//,
      /fileMedia/i,
      /clientApiMedia/,
      /playbackGrants/,
      /fileResponseStream/,
    ],
    automated: ["baseline"],
    manual: ["git-mutations", "changed-surface"],
  },
  {
    id: "github-actions",
    title: "GitHub Actions workflows, runs, dispatch, and PR check navigation",
    patterns: [/GitHubActions/i, /githubWorkflowDefinition/i, /contracts\/github/i],
    automated: ["baseline", "github-actions"],
    manual: ["github-actions-live", "ipc-roundtrip"],
  },
  {
    id: "file-editor",
    title: "Project tree, file editor, Monaco, and file mutations",
    patterns: [
      /FileEditor/i,
      /fileEditor/i,
      /projectTree/i,
      /FileIndex/i,
      /MobileWorkspacePage/,
      /components\/media\//,
      /fileMedia/i,
      /clientApiMedia/,
      /playbackGrants/,
      /fileResponseStream/,
    ],
    automated: ["baseline"],
    manual: ["file-editor", "editor-media"],
  },
  {
    id: "browser",
    title:
      "In-app Browser, internal pages, downloads, passwords, device emulation, find, browser MCP, picker, bookmarks, and Chrome extension",
    patterns: [/browser/i, /chrome-extension/i, /ChromeMcp/i, /picker/i],
    automated: ["baseline", "browser"],
    manual: [],
  },
  {
    id: "schedules",
    title: "Automations: scheduled tasks, persistence, and remote management",
    patterns: [/schedule/i, /AutomationsView/],
    automated: ["baseline", "schedules"],
    manual: ["ipc-roundtrip", "remote-client"],
  },
  {
    id: "settings",
    title: "Settings pages, persistence, profiles, and shortcuts",
    patterns: [
      /Settings/i,
      /settings/i,
      /shortcut/i,
      /ProfileOverlay/i,
      /host\/profile\//,
      /contracts\/costHistory/,
    ],
    automated: ["baseline", "settings"],
    manual: [],
  },
  {
    id: "plugins-marketplace",
    title: "Plugin marketplace, installation, and bundled MCP and skill contributions",
    patterns: [
      /components\/plugins\//i,
      /shared\/(?:contracts\/plugin|plugins\/)/i,
      /PluginsSettings/i,
    ],
    automated: ["settings"],
    manual: [],
  },
  {
    id: "updates-auth-usage",
    title: "Updates, authentication, usage, notifications, and diagnostics",
    patterns: [/update/i, /auth/i, /login/i, /usage/i, /notification/i, /diagnostic/i, /sentry/i],
    automated: ["baseline", "settings"],
    manual: ["native-auth-update"],
  },
  {
    id: "remote-client",
    title: "Remote access, adaptive client, chat sidebar, pairing, and push",
    patterns: [
      /^src\/renderer\/(?:browser|native|pwa|sidebar)\//,
      /^src\/renderer\/staleBuildRecovery\./,
      /remote/i,
      /pairing/i,
      /push/i,
    ],
    automated: ["settings"],
    manual: ["remote-client"],
  },
  {
    id: "native-mcp-setup",
    title: "Explicit provider-wide native MCP configuration setup",
    patterns: [/nativeMcp/i, /NativeMcpSettings/, /mcp\/nativeSetup/],
    automated: ["baseline", "settings"],
    manual: ["ipc-roundtrip", "mcp-extension"],
  },
  {
    id: "mcp-extensions",
    title: "MCP ingress, subagents, hooks, LSP, and extensions",
    patterns: [/mcp/i, /subagent/i, /hook/i, /lsp/i, /extension/i],
    automated: ["baseline"],
    manual: ["mcp-extension"],
  },
  {
    id: "agent-skills",
    title: "Agent skill discovery, management, import, and provider delivery",
    patterns: [/skills?/i, /SlashCommandChip/i, /serializeMentions/i, /promptContent/i],
    automated: ["baseline", "settings"],
    manual: ["skills-manager", "provider-skill-delivery"],
  },
  {
    id: "localization-theme-a11y",
    title: "Localization, appearance, accessibility, and common UI",
    patterns: [
      /i18n/i,
      /locales/i,
      /appearance/i,
      /theme/i,
      /components\/ui/i,
      /components\/common/i,
    ],
    automated: ["baseline", "settings"],
    manual: ["visual-a11y"],
  },
  {
    id: "quick-composer",
    title: "Global quick composer window, motion, dragging, and thread handoff",
    patterns: [/QuickComposer/i, /quickComposer/i],
    automated: ["baseline"],
    manual: ["quick-composer"],
  },
  {
    id: "side-chat",
    title: "Independent GUI side conversations and native window ownership",
    patterns: [/sideChat/i, /SideChat/, /auxiliaryThreadWindows/],
    automated: ["baseline"],
    manual: ["side-chat"],
  },
  {
    id: "performance-diagnostics",
    title: "Optional local process performance recording and shutdown",
    patterns: [
      /^src\/shared\/diagnostics\/(processPerformanceSampler|performanceEvidenceWriter|nodePerformanceDiagnostics)/,
    ],
    automated: ["baseline"],
    manual: ["ipc-roundtrip"],
  },
  {
    id: "shared-runtime",
    title: "Shared contracts, persistence, runtime utilities, and server infrastructure",
    patterns: [
      /^src\/backend\//,
      /^src\/host\//,
      /^src\/shared\//,
      /^src\/supervisor\//,
      /^src\/server\//,
    ],
    automated: ["baseline"],
    manual: ["ipc-roundtrip"],
  },
  {
    id: "renderer-other",
    title: "Other renderer surfaces and overlays",
    patterns: [/^src\/renderer\//],
    automated: ["baseline"],
    manual: ["changed-surface"],
  },
];

export const manualGates = {
  "thread-forks":
    "Fork an earlier completed reply through the icon and tooltip; verify the exact inherited prefix, source link, independent attachments, unchanged source and draft, provider context on first send and after Stop/retry/restart, and persistence after source deletion. Check desktop and compact layouts with no special split-pane option.",
  "device-workspace":
    "Discover/start/attach an isolated emulator or simulator on a supported host, verify preview, tap/swipe/text, screenshot and accessibility, separate view/control and agent consent, remote denial/reconnect, then detach and confirm the device remains running. Record unavailable host platforms explicitly.",

  "delegated-agent-recovery":
    "Restart an isolated host with historical native and Crossagent rows; verify terminal state, retained output, current/stale snapshot fencing and live-run preservation.",
  "remote-usage":
    "Select two isolated hosts with matching provider IDs, verify separate accounts and real host collection, then check attached Electron, viewer/auth denial, stale/offline/reconnect, and compact browser settings. Credentials must remain on each owning host.",
  "live-voice":
    "Start voice from the composer, exchange speech, mute, hang up, and verify microphone cleanup and saved transcripts.",
  "changed-surface": "Exercise the changed renderer surface through its real controls.",
  "file-editor": "Open, edit, save, rename, and close a fixture file.",
  "editor-media":
    "Inspect images and inert SVG source/preview; play and seek audio/video, reload changed files, and verify desktop plus paired compact presentation.",
  "git-mutations": "Stage/unstage a fixture file and open Git Review without touching user data.",
  "github-actions-live":
    "Against an isolated GitHub fixture, list workflows and runs, dispatch a safe workflow, then verify rerun and delete controls.",
  "ipc-roundtrip":
    "Exercise one real renderer-to-main/supervisor round-trip per changed IPC family.",
  "mcp-extension":
    "Start the changed MCP/hook/extension path and verify one request-response cycle.",
  "native-auth-update": "Verify changed native login/update/notification flows on the target OS.",
  "project-mutations":
    "Create or select an isolated project/worktree and verify persistence after reload.",
  "quick-composer":
    "Invoke the global composer, drag and reopen it, exercise controls and dismissal motion, then submit and verify the new thread opens in the main window.",
  "side-chat":
    "Open the right panel from bare /btw and the separate + item, send /btw questions with hidden parent context, detach/attach the same session and draft, reload, follow up, and close without changing the parent.",
  "provider-live":
    "Launch a fresh isolated thread with each changed provider and observe first output.",
  "provider-skill-delivery":
    "Launch each supported provider with an isolated managed skill and verify the provider discovers and invokes it.",
  "remote-client":
    "Pair the canonical app in an isolated browser or native shell and verify reconnect plus one read-only action; for push changes, verify background delivery and notification-tap routing.",
  "runtime-requests": "Trigger approval and structured-input requests; deny or submit safely.",
  "terminal-pty":
    "Launch the changed terminal surface, send input, resize, interrupt, and stop the real PTY. For the global terminal, verify home cwd and the same shell across hide/show and project/thread switches.",
  "skills-manager":
    "Discover, import, disable, re-enable, and delete fixture skills through the Skills manager and its IPC bridge.",
  "visual-a11y":
    "Inspect keyboard focus, accessible names, light/dark themes, and a non-English locale.",
};

export function isProductionFile(file) {
  if (!productionRoots.some((root) => file.startsWith(root))) return false;
  if (!/\.(?:[cm]?[jt]sx?|css)$/.test(file)) return false;
  return !/(?:^|\/)(?:__tests__|fixtures)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
}

export function areasForFile(file) {
  return functionalAreas.filter((area) => area.patterns.some((pattern) => pattern.test(file)));
}
