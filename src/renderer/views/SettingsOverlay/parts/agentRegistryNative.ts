import type { ComponentType, ReactNode } from "react";
import { msg } from "@lingui/core/macro";
import {
  DevinAgentSettingsPanel,
  devinProfileSupport,
} from "@/renderer/components/providers/devin/profileSettings";
import type { MessageDescriptor } from "@lingui/core";
import type {
  AgentInstanceConfig,
  AgentKind,
  AgentProviderMetadata,
  AgentStatus,
  CreateProfilePayload,
  Project,
} from "@/shared/contracts";
import { isMac, isWindows } from "@/renderer/bridge";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import {
  LOCAL_AGENT_MANAGEMENT_HOST,
  type AgentManagementHost,
} from "../../../components/providers/settings/agentManagementHost";
import type { AgentSettingsHost } from "../../../components/providers/settings/AgentSettingsHostContext";
import { claudeProfileSupport } from "../../../components/providers/settings/ClaudeProfileSettings";
import { ClaudeAgentSettingsPanel } from "@/renderer/components/providers/claude/AgentSettingsPanel";
import {
  CodexAgentSettingsPanel,
  codexProfileSupport,
} from "@/renderer/components/providers/codex/profileSettings";
import {
  GeminiAgentSettingsPanel,
  geminiProfileSupport,
} from "@/renderer/components/providers/gemini/profileSettings";
import {
  grokProfileSupport,
  GrokProviderSettings,
} from "@/renderer/components/providers/grok/profileSettings";
import { OPENCODE_INSTALL_COMMANDS } from "@/renderer/components/providers/opencode/installCommands";
import {
  OpenCodeAgentSettingsPanel,
  opencodeProfileSupport,
} from "@/renderer/components/providers/opencode/profileSettings";
import { DeepSeekProviderSettings } from "@/renderer/components/providers/deepseek/DeepSeekProviderSettings";
import { FxProviderSettings } from "@/renderer/components/providers/fx/FxProviderSettings";
import { MuseContributorModeSettings } from "@/renderer/components/providers/muse/MuseContributorModeSettings";
import { cursorRuntimeSlots } from "./cursorRuntimeInstall";
import type { NativeAgentRuntimeSlots } from "./nativeAgentRuntimes";
import { antigravityCliInstallCommand, antigravityRuntimeSlots } from "./antigravityRuntimeInstall";

/**
 * Props handed to a provider's `settingsPanel`. Panels may consume any
 * subset; `SingleAgentSettings` supplies them all.
 */
export interface NativeAgentSettingsPanelProps {
  agentKind: string;
  statuses: readonly AgentStatus[];
  /**
   * All installed statuses for the selected host/environment, across provider
   * kinds. Profile dialogs use this shared inventory for local model
   * suggestions instead of requiring a provider to fetch its own.
   */
  hostStatuses?: readonly AgentStatus[] | undefined;
  /**
   * True only when the client itself is the selected native host (actual
   * desktop, not a browser/PWA attached to a host). Local file pickers may use
   * the same-machine fast path only in this case.
   */
  workspaceIsClientDevice?: boolean | undefined;
  wslDistros: string[];
  onOpenProfile?: ((profileKind: string) => void) | undefined;
}

export interface NativeAgentAcpRegistryAlias {
  id: string;
  /** The app can run this registry agent through its built-in native adapter. */
  nativeSupport?: boolean;
  /** Suppress a retired registry artifact even when an older host reports an installation. */
  retired?: boolean;
}

/**
 * How a provider's profiles connect to a model server on the profile's host.
 * Present only for providers that can launch a profile against one endpoint
 * and model, so a harness without a route factory hides the connection and
 * model-server controls instead of offering a choice that cannot be saved.
 */
export interface NativeAgentProfileLocalSupport {
  /**
   * The loopback endpoint offered for "Ollama on this host". This is the
   * provider's own base-URL shape (some providers need `/v1`, others append
   * their own request path).
   */
  ollamaEndpoint: string;
  /** Turns the shared local-model draft into a sealed create payload. */
  createPayload(input: {
    id: string;
    displayName: string;
    endpoint: string;
    /** Exact route sent on the wire; may be a context-derived Ollama alias. */
    model: string;
    /** Original installed model behind a context-derived alias. */
    baseModel?: string;
    /** Ollama context window baked into that alias. */
    contextLength?: number;
  }): CreateProfilePayload;
  /** Provider-owned qualification of the endpoint/model contract. */
  modelHint?: ReactNode;
  /**
   * Exact model ids discovered on the selected host for this endpoint shape.
   * Providers own the route prefix and filter (e.g. one provider's discovered
   * Ollama routes), so the shared dialog only renders what it is given.
   */
  modelSuggestions?(statuses: readonly AgentStatus[]): readonly string[];
}

/**
 * Declares that a provider's profiles can be created from the shared Add
 * profile dialog. Providers without it keep the legacy inline form, including
 * account/credential fields that have no local-model equivalent.
 */
export interface NativeAgentProfileAddSupport {
  /** Harness name in the Add profile dialog's picker. */
  label: MessageDescriptor;
  /** Lower sorts first in the harness picker. */
  order?: number;
  /** Local model-server support; absent when the provider has no route factory yet. */
  local?: NativeAgentProfileLocalSupport;
}

/** The one add-form field a provider needs beside the profile name. */
export interface NativeAgentProfileField {
  ariaLabel: MessageDescriptor;
  placeholder?: MessageDescriptor;
  /**
   * Derived placeholder that doubles as the value when left empty. `id` is the
   * collision-free instance id the profile will be created with; derive
   * anything that must stay unique per profile (a config/home directory) from
   * it rather than from `name`, since distinct names can slugify alike.
   */
  placeholderFor?: (name: string, id: string) => string;
  /** Rendered masked and never echoed back once saved. */
  secret?: boolean;
  /** Blocks submission while empty. */
  required?: boolean;
}

/**
 * Declares that a provider supports several profiles, and supplies the only
 * parts of the profile flow that differ between providers. `AgentProfileList`
 * renders everything else, so a new multi-profile provider adds this descriptor
 * plus its `driver` in `AGENT_PROFILE_DRIVERS` and a supervisor profile-adapter
 * factory — no shared file grows a branch.
 */
export interface NativeAgentProfileSupport {
  /** `AgentInstanceConfig.driver` for this provider's profiles. */
  driver: string;
  /** Copy under the shared "Profiles" heading. */
  description: ReactNode;
  /** Present when the shared Add profile dialog can create this provider's profiles. */
  addProfile?: NativeAgentProfileAddSupport;
  field?: NativeAgentProfileField;
  /**
   * Secondary line under a profile's name in the list. A component, not a
   * plain render function, so a provider can subscribe to its own settings
   * (Cursor's per-profile runtime) instead of reading a snapshot once.
   */
  RowSubtitle: ComponentType<{ instance: AgentInstanceConfig }>;
  /** What removing this profile costs, shown in the confirmation dialog. */
  removalBody: (profileName: string) => ReactNode;
  /** Turns the add form into a sealed `createProfile` payload. */
  createPayload: (input: {
    id: string;
    displayName: string;
    field: string;
  }) => CreateProfilePayload;
  /**
   * Runs after the instance is created and before the settings flush, for
   * provider settings that must exist by the first detection pass. `statuses`
   * is the base provider's detection, so a provider can pin a setting to what
   * is actually installed (Cursor's GUI runtime) without reaching into a store.
   */
  onCreated?: (input: {
    profileKind: string;
    instance: AgentInstanceConfig;
    statuses: readonly AgentStatus[];
    settingsHost: AgentSettingsHost;
  }) => void | Promise<void>;
}

export interface NativeAgentRegistryEntry {
  id: AgentKind;
  description: MessageDescriptor;
  installCommand: (project: Project) => string;
  docsUrl: string;
  /**
   * Providers whose tile hosts several independently installed runtimes declare
   * them here. The registry card then renders install targets, installed tags,
   * versions and update actions generically from these slots plus the detected
   * `AgentStatus.runtimeVariants`, instead of a single all-or-nothing install.
   */
  runtimeSlots?: NativeAgentRuntimeSlots;
  /** Runtime rows rendered by the generic detail page when its panel owns other runtimes. */
  settingsRuntimeSlots?: NativeAgentRuntimeSlots;
  /**
   * ACP registry ids that belong to this built-in provider family. Registry
   * cards use these aliases to resolve native installs and hide redundant ACP
   * wrappers. `nativeSupport` marks aliases whose ACP implementation is driven
   * directly by the built-in adapter.
   */
  acpRegistryAliases?: readonly NativeAgentAcpRegistryAlias[];
  /**
   * Provider-specific settings UI rendered by `SingleAgentSettings` below the
   * environment rows. Matched by `baseAgentKind`, so instance-scoped kinds
   * (Claude profiles) render their base provider's panel.
   */
  settingsPanel?: ComponentType<NativeAgentSettingsPanelProps>;
  /**
   * The provider's `settingsPanel` owns sign-in UI, so `SingleAgentSettings`
   * suppresses its generic auth section (e.g. OpenCode authenticates per AI
   * provider — a generic single sign-in row would be redundant).
   */
  ownsAuthUi?: boolean;
  /**
   * The provider's settings panel supplies its own installation and update
   * controls, so `SingleAgentSettings` omits its generic environment rows.
   */
  ownsInstallRows?: boolean;
  /**
   * Resolve the provider's signed-in account when it isn't part of the
   * detected status (for example, when credentials sit in the OS keyring).
   * Called when the agent's settings page opens;
   * resolving `undefined` hides the account line.
   */
  accountResolver?: (
    wslDistros: string[],
    host?: AgentManagementHost,
  ) => Promise<AgentProviderMetadata | undefined>;
  /**
   * The provider keeps several profiles (extra accounts or configurations),
   * listed on its base settings page and reachable as `<driver>:<id>` agent
   * kinds. Absent for single-account providers.
   */
  profiles?: NativeAgentProfileSupport;
}

const POSIX_MISSING_CURL_NPM_MESSAGE =
  "printf 'No supported installer found. Install curl or Node.js/npm first, then refresh detected agents.\\n'";
const MAC_MISSING_CURL_BREW_NPM_MESSAGE =
  "printf 'No supported installer found. Install curl, Homebrew, or Node.js/npm first, then refresh detected agents.\\n'";
const MAC_MISSING_BREW_NPM_MESSAGE =
  "printf 'No supported installer found. Install Homebrew or Node.js/npm first, then refresh detected agents.\\n'";
const MAC_MISSING_CURL_BREW_MESSAGE =
  "printf 'No supported installer found. Install curl or Homebrew first, then refresh detected agents.\\n'";
const POSIX_MISSING_CURL_MESSAGE =
  "printf 'curl is required to install this agent. Install curl, then refresh detected agents.\\n'";
const POSIX_MISSING_NPM_MESSAGE =
  "printf 'npm is required to install this agent. Install Node.js/npm first, then refresh detected agents.\\n'";

function isWslProject(project: Project): boolean {
  return project.location.kind === "wsl";
}

function resolveProjectPlatform(project: Project): "win32" | "darwin" | "linux" {
  if (project.location.kind === "wsl") return "linux";
  if (project.location.kind === "windows") return "win32";
  const serverId = project.remoteServerId ?? project.location.remoteServerId;
  if (serverId) {
    const serverPlatform = useRemoteServersStore
      .getState()
      .servers.find((server) => remoteConnectionKey(server) === serverId)?.platform;
    return serverPlatform ?? "linux";
  }
  return isWindows() ? "win32" : isMac() ? "darwin" : "linux";
}

function posixOrWindows(project: Project, posix: string, windows: string): string {
  return isWslProject(project) || resolveProjectPlatform(project) !== "win32" ? posix : windows;
}

function nativeInstallCommand(
  project: Project,
  commands: { mac: string; posix: string; windows: string },
): string {
  if (isWslProject(project)) return commands.posix;
  const platform = resolveProjectPlatform(project);
  if (platform === "win32") return commands.windows;
  return platform === "darwin" ? commands.mac : commands.posix;
}

const grokCliInstallCommand = (project: Project) =>
  nativeInstallCommand(project, {
    mac:
      "if command -v curl >/dev/null 2>&1; then curl -fsSL https://grok.com/product/build/install.sh | bash; " +
      "else printf 'curl is required to install Grok Build CLI. Install curl, then refresh detected agents.\\n'; fi",
    posix:
      "if command -v curl >/dev/null 2>&1; then curl -fsSL https://grok.com/product/build/install.sh | bash; " +
      "else printf 'curl is required to install Grok Build CLI. Install curl, then refresh detected agents.\\n'; fi",
    windows:
      "if (Get-Command irm -ErrorAction SilentlyContinue) { irm https://grok.com/product/build/install.ps1 | iex } else { Write-Host 'No supported installer found. Install PowerShell Invoke-RestMethod first, then refresh detected agents.' }",
  });

const grokCliSlot = {
  id: "acp",
  badge: "CLI / ACP",
  installCommand: grokCliInstallCommand,
  installLabel: (environment: string | undefined) =>
    environment ? msg`Install CLI / ACP in ${environment}` : msg`Install CLI / ACP`,
  installedTag: msg`Installed`,
  notInstalledTag: msg`Not installed`,
};

export const NATIVE_AGENT_REGISTRY_ENTRIES: NativeAgentRegistryEntry[] = [
  {
    id: "deepseek",
    settingsPanel: DeepSeekProviderSettings,
    description: msg`DeepSeek Harness chat with persistent sessions, reasoning controls, and MCP tools. Configure credentials with dsh web.`,
    docsUrl: "https://github.com/deepseek-ai/deepseek-harness",
    installCommand: (project) =>
      posixOrWindows(
        project,
        "if command -v npm >/dev/null 2>&1; then npm install -g @deepseek-ai/dsh@next; else " +
          POSIX_MISSING_NPM_MESSAGE +
          "; fi",
        "if (Get-Command npm -ErrorAction SilentlyContinue) { npm install -g @deepseek-ai/dsh@next } else { Write-Host 'No supported installer found. Install Node.js/npm first, then refresh detected agents.' }",
      ),
  },
  {
    id: "codex",
    acpRegistryAliases: [{ id: "codex-acp" }],
    description: msg`First-class Codex CLI integration using Poracode's native app-server runtime.`,
    docsUrl: "https://developers.openai.com/codex/cli",
    installCommand: (project) =>
      nativeInstallCommand(project, {
        mac:
          "if command -v curl >/dev/null 2>&1; then curl -fsSL https://chatgpt.com/codex/install.sh | sh; " +
          "elif command -v brew >/dev/null 2>&1; then brew install --cask codex; " +
          "elif command -v npm >/dev/null 2>&1; then npm install -g @openai/codex; else " +
          MAC_MISSING_CURL_BREW_NPM_MESSAGE +
          "; fi",
        posix:
          "if command -v curl >/dev/null 2>&1; then curl -fsSL https://chatgpt.com/codex/install.sh | sh; " +
          "elif command -v npm >/dev/null 2>&1; then npm install -g @openai/codex; else " +
          POSIX_MISSING_CURL_NPM_MESSAGE +
          "; fi",
        windows:
          "if (Get-Command powershell -ErrorAction SilentlyContinue) { powershell -ExecutionPolicy ByPass -c \"irm https://chatgpt.com/codex/install.ps1 | iex\" } elseif (Get-Command npm -ErrorAction SilentlyContinue) { npm install -g @openai/codex } else { Write-Host 'No supported installer found. Install Windows PowerShell or Node.js/npm first, then refresh detected agents.' }",
      }),
    settingsPanel: CodexAgentSettingsPanel,
    profiles: codexProfileSupport,
  },
  {
    id: "claude",
    acpRegistryAliases: [{ id: "claude-acp" }],
    description: msg`First-class Claude Code integration using Poracode's native SDK runtime.`,
    docsUrl: "https://code.claude.com/docs/en/setup",
    installCommand: (project) =>
      nativeInstallCommand(project, {
        mac:
          "if command -v curl >/dev/null 2>&1; then curl -fsSL https://claude.ai/install.sh | bash; " +
          "elif command -v brew >/dev/null 2>&1; then brew install --cask claude-code; else " +
          MAC_MISSING_CURL_BREW_MESSAGE +
          "; fi",
        posix:
          "if command -v curl >/dev/null 2>&1; then curl -fsSL https://claude.ai/install.sh | bash; else " +
          POSIX_MISSING_CURL_MESSAGE +
          "; fi",
        windows:
          "if (Get-Command irm -ErrorAction SilentlyContinue) { irm https://claude.ai/install.ps1 | iex } elseif (Get-Command curl.exe -ErrorAction SilentlyContinue) { cmd /c \"curl -fsSL https://claude.ai/install.cmd -o install.cmd && install.cmd && del install.cmd\" } elseif (Get-Command winget -ErrorAction SilentlyContinue) { winget install Anthropic.ClaudeCode } else { Write-Host 'No supported installer found. Install PowerShell Invoke-RestMethod, curl, or WinGet first, then refresh detected agents.' }",
      }),
    settingsPanel: ClaudeAgentSettingsPanel,
    profiles: claudeProfileSupport,
  },
  {
    id: "opencode",
    acpRegistryAliases: [{ id: "opencode" }],
    description: msg`First-class OpenCode integration with native terminal and GUI sessions.`,
    docsUrl: "https://opencode.ai/docs/",
    installCommand: (project) =>
      nativeInstallCommand(project, {
        mac: OPENCODE_INSTALL_COMMANDS.posix,
        posix: OPENCODE_INSTALL_COMMANDS.posix,
        windows: OPENCODE_INSTALL_COMMANDS.windows,
      }),
    settingsPanel: OpenCodeAgentSettingsPanel,
    ownsAuthUi: true,
    profiles: opencodeProfileSupport,
  },
  {
    id: "pi",
    acpRegistryAliases: [{ id: "pi-acp" }],
    description: msg`First-class Pi integration using a real terminal and Pi's native SDK runtime.`,
    docsUrl: "https://pi.dev/docs/latest",
    installCommand: (project) =>
      nativeInstallCommand(project, {
        mac:
          "if command -v curl >/dev/null 2>&1; then curl -fsSL https://pi.dev/install.sh | sh; " +
          "elif command -v npm >/dev/null 2>&1; then npm install -g @earendil-works/pi-coding-agent; else " +
          POSIX_MISSING_CURL_NPM_MESSAGE +
          "; fi",
        posix:
          "if command -v curl >/dev/null 2>&1; then curl -fsSL https://pi.dev/install.sh | sh; " +
          "elif command -v npm >/dev/null 2>&1; then npm install -g @earendil-works/pi-coding-agent; else " +
          POSIX_MISSING_CURL_NPM_MESSAGE +
          "; fi",
        windows:
          "if (Get-Command irm -ErrorAction SilentlyContinue) { irm https://pi.dev/install.ps1 | iex } elseif (Get-Command npm -ErrorAction SilentlyContinue) { npm install -g @earendil-works/pi-coding-agent } else { Write-Host 'No supported installer found. Install PowerShell Invoke-RestMethod or Node.js/npm first, then refresh detected agents.' }",
      }),
  },
  {
    id: "grok",
    acpRegistryAliases: [
      { id: "grok-build", nativeSupport: true },
      { id: "cursor", retired: true },
    ],
    description: msg`Run Grok Build in a terminal or use ACP for chat.`,
    profiles: grokProfileSupport,
    settingsPanel: GrokProviderSettings,
    docsUrl: "https://grok.com/product/build",
    installCommand: grokCliInstallCommand,
    runtimeSlots: { runtimes: [grokCliSlot, ...cursorRuntimeSlots.runtimes] },
    settingsRuntimeSlots: { runtimes: [grokCliSlot], separateEnvironmentRows: true },
  },
  {
    id: "kimi",
    description: msg`First-class Kimi Code CLI integration using Poracode's native runtime.`,
    docsUrl: "https://www.kimi.com/code/docs/en/",
    installCommand: (project) =>
      posixOrWindows(
        project,
        "if command -v curl >/dev/null 2>&1; then curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash; " +
          "else printf 'curl is required to install Kimi Code. Install curl, then refresh detected agents.\\n'; fi",
        "if (Get-Command irm -ErrorAction SilentlyContinue) { irm https://code.kimi.com/kimi-code/install.ps1 | iex } else { Write-Host 'No supported installer found. Install PowerShell Invoke-RestMethod first, then refresh detected agents.' }",
      ),
  },
  {
    id: "muse",
    description: msg`First-class Muse Code integration using Poracode's native terminal and GUI runtimes.`,
    docsUrl: "https://dev.meta.ai/docs/muse-code",
    settingsPanel: MuseContributorModeSettings,
    // Muse Code ships a native Windows build via the official PowerShell installer.
    installCommand: (project) =>
      posixOrWindows(
        project,
        "if command -v curl >/dev/null 2>&1; then curl -fsSL https://dev.meta.ai/install.sh | bash; " +
          "else printf 'curl is required to install Muse Code. Install curl, then refresh detected agents.\\n'; fi",
        "if (Get-Command irm -ErrorAction SilentlyContinue) { irm https://dev.meta.ai/install.ps1 | iex } else { Write-Host 'No supported installer found. Install PowerShell Invoke-RestMethod first, then refresh detected agents.' }",
      ),
  },
  {
    id: "factory",
    acpRegistryAliases: [{ id: "factory-droid", nativeSupport: true }],
    description: msg`First-class Factory Droid integration using Poracode's ACP runtime.`,
    docsUrl: "https://docs.factory.ai/cli/getting-started/overview",
    installCommand: (project) =>
      posixOrWindows(
        project,
        "if command -v curl >/dev/null 2>&1; then curl -fsSL https://app.factory.ai/cli | sh; " +
          "elif command -v npm >/dev/null 2>&1; then npm install -g droid; else " +
          POSIX_MISSING_CURL_NPM_MESSAGE +
          "; fi",
        "if (Get-Command irm -ErrorAction SilentlyContinue) { irm https://app.factory.ai/cli/windows | iex } elseif (Get-Command npm -ErrorAction SilentlyContinue) { npm install -g droid } else { Write-Host 'No supported installer found. Install PowerShell Invoke-RestMethod or Node.js/npm first, then refresh detected agents.' }",
      ),
  },
  {
    id: "antigravity",
    description: msg`First-class Antigravity integration with terminal and built-in ACP Chat runtimes.`,
    docsUrl: "https://antigravity.google/docs/ide/extensions/zed/",
    installCommand: antigravityCliInstallCommand,
    runtimeSlots: antigravityRuntimeSlots,
    // Antigravity account metadata is limited to what supported CLI/ACP
    // detection reports; the credential itself stays in the OS keyring.
    accountResolver: (wslDistros, host = LOCAL_AGENT_MANAGEMENT_HOST) =>
      host
        .resolveAgentAccount({ agentKind: "antigravity", wslDistros })
        .then((result) => result.account),
  },
  {
    id: "commandcode",
    description: msg`First-class Command Code CLI integration using Poracode's native runtime.`,
    docsUrl: "https://commandcode.ai/docs/quickstart",
    installCommand: (project) =>
      nativeInstallCommand(project, {
        mac:
          "if command -v npm >/dev/null 2>&1; then npm install -g command-code@latest; else " +
          "printf 'npm is required to install Command Code. Install Node.js/npm first, then refresh detected agents.\\n'; fi",
        posix:
          "if command -v npm >/dev/null 2>&1; then npm install -g command-code@latest && " +
          'prefix="$(npm config get prefix)" && mkdir -p "$HOME/.local/bin" && ' +
          'ln -sf "$prefix/bin/command-code" "$HOME/.local/bin/command-code"; else ' +
          "printf 'npm is required to install Command Code. Install Node.js/npm first, then refresh detected agents.\\n'; fi",
        windows:
          "if (Get-Command npm -ErrorAction SilentlyContinue) { npm install -g command-code@latest } else { Write-Host 'No supported installer found. Install Node.js/npm first, then refresh detected agents.' }",
      }),
  },
  {
    id: "gemini",
    acpRegistryAliases: [{ id: "gemini", nativeSupport: true }],
    description: msg`First-class Gemini CLI integration using Poracode's native runtime.`,
    docsUrl: "https://github.com/google-gemini/gemini-cli",
    installCommand: (project) =>
      nativeInstallCommand(project, {
        mac:
          "if command -v npm >/dev/null 2>&1; then npm install -g @google/gemini-cli; " +
          "elif command -v brew >/dev/null 2>&1; then brew install gemini-cli; else " +
          MAC_MISSING_BREW_NPM_MESSAGE +
          "; fi",
        posix:
          "if command -v npm >/dev/null 2>&1; then npm install -g @google/gemini-cli; else " +
          POSIX_MISSING_NPM_MESSAGE +
          "; fi",
        windows:
          "if (Get-Command npm -ErrorAction SilentlyContinue) { npm install -g @google/gemini-cli } else { Write-Host 'No supported installer found. Install Node.js/npm first, then refresh detected agents.' }",
      }),
    settingsPanel: GeminiAgentSettingsPanel,
    profiles: geminiProfileSupport,
  },
  {
    id: "qwen",
    description: msg`First-class Qwen Code integration using Poracode's native terminal and ACP runtimes.`,
    docsUrl: "https://qwenlm.github.io/qwen-code-docs/en/users/quickstart/",
    installCommand: (project) =>
      nativeInstallCommand(project, {
        mac:
          "if command -v curl >/dev/null 2>&1; then curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash; " +
          "elif command -v brew >/dev/null 2>&1; then brew install qwen-code; " +
          "elif command -v npm >/dev/null 2>&1; then npm install -g @qwen-code/qwen-code@latest; else " +
          MAC_MISSING_CURL_BREW_NPM_MESSAGE +
          "; fi",
        posix:
          "if command -v curl >/dev/null 2>&1; then curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash; " +
          "elif command -v npm >/dev/null 2>&1; then npm install -g @qwen-code/qwen-code@latest; else " +
          POSIX_MISSING_CURL_NPM_MESSAGE +
          "; fi",
        windows:
          "if (Get-Command irm -ErrorAction SilentlyContinue) { irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex } elseif (Get-Command npm -ErrorAction SilentlyContinue) { npm install -g @qwen-code/qwen-code@latest } else { Write-Host 'No supported installer found. Install PowerShell Invoke-RestMethod or Node.js/npm first, then refresh detected agents.' }",
      }),
  },
  {
    id: "qoder",
    acpRegistryAliases: [{ id: "qoder", nativeSupport: true }],
    description: msg`First-class Qoder CLI integration using Poracode's native terminal and ACP runtimes.`,
    docsUrl: "https://docs.qoder.com/en/cli/quick-start",
    installCommand: (project) =>
      posixOrWindows(
        project,
        "if command -v curl >/dev/null 2>&1; then curl -fsSL https://qoder.com/install | bash; " +
          "elif command -v npm >/dev/null 2>&1; then npm install -g @qoder-ai/qodercli@latest; else " +
          POSIX_MISSING_CURL_NPM_MESSAGE +
          "; fi",
        "if (Get-Command irm -ErrorAction SilentlyContinue) { irm https://qoder.com/install.ps1 | iex } elseif (Get-Command npm -ErrorAction SilentlyContinue) { npm install -g @qoder-ai/qodercli@latest } else { Write-Host 'No supported installer found. Install PowerShell Invoke-RestMethod or Node.js/npm first, then refresh detected agents.' }",
      ),
  },
  {
    id: "devin",
    settingsPanel: DevinAgentSettingsPanel,
    profiles: devinProfileSupport,
    description: msg`Devin CLI with terminal and structured chat support.`,
    docsUrl: "https://docs.devin.ai/cli",
    installCommand: (project) =>
      nativeInstallCommand(project, {
        mac: "if command -v brew >/dev/null 2>&1; then brew install --cask devin-cli; else curl -fsSL https://cli.devin.ai/install.sh | bash; fi",
        posix: "curl -fsSL https://cli.devin.ai/install.sh | bash",
        windows:
          "if (Get-Command winget -ErrorAction SilentlyContinue) { winget install --id CognitionAI.DevinCLI } else { irm https://static.devin.ai/cli/setup.ps1 | iex }",
      }),
  },
  {
    id: "copilot",
    acpRegistryAliases: [
      { id: "github-copilot", nativeSupport: true },
      { id: "github-copilot-cli", nativeSupport: true },
    ],
    description: msg`First-class GitHub Copilot CLI integration using Poracode's native runtime.`,
    docsUrl:
      "https://docs.github.com/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli",
    installCommand: (project) =>
      nativeInstallCommand(project, {
        mac:
          "if command -v curl >/dev/null 2>&1; then curl -fsSL https://gh.io/copilot-install | bash; " +
          "elif command -v brew >/dev/null 2>&1; then brew install --cask copilot-cli; " +
          "elif command -v npm >/dev/null 2>&1; then npm install -g @github/copilot; else " +
          MAC_MISSING_CURL_BREW_NPM_MESSAGE +
          "; fi",
        posix:
          "if command -v curl >/dev/null 2>&1; then curl -fsSL https://gh.io/copilot-install | bash; " +
          "elif command -v npm >/dev/null 2>&1; then npm install -g @github/copilot; else " +
          POSIX_MISSING_CURL_NPM_MESSAGE +
          "; fi",
        windows:
          "if (Get-Command winget -ErrorAction SilentlyContinue) { winget install GitHub.Copilot } elseif (Get-Command npm -ErrorAction SilentlyContinue) { npm install -g @github/copilot } else { Write-Host 'No supported installer found. Install WinGet or Node.js/npm first, then refresh detected agents.' }",
      }),
  },
  {
    // fx ships no native Windows build; Windows projects install it through WSL.
    id: "fx",
    description: msg`First-class Vercel fx integration using Poracode's native terminal and ACP runtimes.`,
    docsUrl: "https://fx.sh/docs/getting-started/installation",
    settingsPanel: FxProviderSettings,
    ownsAuthUi: true,
    installCommand: (project) =>
      posixOrWindows(
        project,
        "if command -v curl >/dev/null 2>&1; then curl -fsSL https://fx.sh/setup.sh | bash; else " +
          POSIX_MISSING_CURL_MESSAGE +
          "; fi",
        "Write-Host 'fx runs on macOS and Linux. Open this project in WSL to install fx, then refresh detected agents.'",
      ),
  },
];

function buildAcpRegistryAliasMap(
  entries: readonly NativeAgentRegistryEntry[],
): Map<string, { familyKind: AgentKind; nativeSupport: boolean; retired: boolean }> {
  const aliases = new Map<
    string,
    { familyKind: AgentKind; nativeSupport: boolean; retired: boolean }
  >();
  for (const entry of entries) {
    for (const alias of entry.acpRegistryAliases ?? []) {
      if (aliases.has(alias.id)) {
        throw new Error(`Duplicate native ACP registry alias: ${alias.id}`);
      }
      aliases.set(alias.id, {
        familyKind: entry.id,
        nativeSupport: alias.nativeSupport === true,
        retired: alias.retired === true,
      });
    }
  }
  return aliases;
}

const ACP_REGISTRY_ALIASES = buildAcpRegistryAliasMap(NATIVE_AGENT_REGISTRY_ENTRIES);

export const KNOWN_NATIVE_FAMILY_ACP_AGENT_IDS: ReadonlySet<string> = new Set(
  ACP_REGISTRY_ALIASES.keys(),
);

export const RETIRED_NATIVE_FAMILY_ACP_AGENT_IDS: ReadonlySet<string> = new Set(
  [...ACP_REGISTRY_ALIASES].filter(([, alias]) => alias.retired).map(([agentId]) => agentId),
);

export const APP_SUPPORTED_ACP_AGENT_IDS: ReadonlySet<string> = new Set(
  [...ACP_REGISTRY_ALIASES].filter(([, alias]) => alias.nativeSupport).map(([agentId]) => agentId),
);

export const REGISTRY_AGENT_FAMILY_KIND: Readonly<Record<string, AgentKind>> = Object.freeze(
  Object.fromEntries(
    [...ACP_REGISTRY_ALIASES].map(([agentId, alias]) => [agentId, alias.familyKind]),
  ),
);
