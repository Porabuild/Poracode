/**
 * Declarative manifests for the Phase 6 "class 1" ACP providers.
 *
 * Rust `poracode_supervisor` consumes the same schema through
 * `AcpProviderManifest`, so every field name and value here must stay in sync
 * with the live TypeScript adapters. Provider-specific knowledge stays inside
 * this provider-layer module; shared host/UI code never imports it.
 */
import { z } from "zod";

/**
 * Mirrors `poracode_supervisor::AcpProviderManifest` (serde camelCase).
 *
 * - `binary` is the executable spawned for the ACP session. The generic ACP
 *   driver has no fixed executable (each registered instance supplies one), so
 *   its manifest uses the empty-string sentinel.
 * - `acpArgs` is the static subcommand/argument prefix that selects ACP mode.
 *   Per-thread model/approval flags are layered before or after it by the
 *   provider's command builder and are not part of the manifest.
 * - `supportsMcp` means the provider can receive Poracode MCP servers over the
 *   ACP session.
 * - `supportsSteering` means the provider advertises and accepts native
 *   prompt steering while a turn is running.
 * - `supportsSessionResume` is the provider's default resume declaration; the
 *   generic driver can upgrade it from its capability probe.
 * - `hookSupported` means the adapter installs a Poracode CLI hook plugin for
 *   working/idle status.
 */
export const acpProviderManifestSchema = z
  .object({
    id: z.string().min(1),
    displayName: z.string().min(1),
    binary: z.string(),
    acpArgs: z.array(z.string()),
    supportsMcp: z.boolean(),
    supportsSteering: z.boolean(),
    supportsSessionResume: z.boolean(),
    hookSupported: z.boolean(),
  })
  .strict();

export type AcpProviderManifest = z.infer<typeof acpProviderManifestSchema>;

export const acpProviderManifestsSchema = z.array(acpProviderManifestSchema);

/**
 * The 10 class 1 ACP providers. Each entry is validated at module load so a
 * malformed manifest fails before it can reach the Rust supervisor.
 */
export const CLASS1_ACP_PROVIDER_MANIFESTS: AcpProviderManifest[] =
  acpProviderManifestsSchema.parse([
    // Auth: terminal login `qwen -i /auth`; API keys such as DASHSCOPE_API_KEY /
    // OPENAI_API_KEY. Newer CLIs add `--restore-ask-user-question`; the static
    // ACP prefix stays `--acp`.
    {
      id: "qwen",
      displayName: "Qwen Code",
      binary: "qwen",
      acpArgs: ["--acp"],
      supportsMcp: true,
      supportsSteering: false,
      supportsSessionResume: true,
      hookSupported: false,
    },
    // Auth: `qodercli login`, QODER_PERSONAL_ACCESS_TOKEN, or ~/.qoder/.auth/user.
    // Hook plugin: poracode-status@qoder.
    {
      id: "qoder",
      displayName: "Qoder",
      binary: "qodercli",
      acpArgs: ["--acp"],
      supportsMcp: true,
      supportsSteering: false,
      supportsSessionResume: true,
      hookSupported: true,
    },
    // Auth: FACTORY_API_KEY. Auto-update is disabled through
    // DROID_DISABLE_AUTO_UPDATE. Droid assumes HTTP MCP capability when
    // initialize omits it, and supports native prompt steering.
    {
      id: "factory",
      displayName: "Factory Droid",
      binary: "droid",
      acpArgs: ["exec", "--output-format", "acp"],
      supportsMcp: true,
      supportsSteering: true,
      supportsSessionResume: true,
      hookSupported: false,
    },
    // Auth: `fx login` / AI_GATEWAY_API_KEY / VERCEL_OIDC_TOKEN. Native MCP
    // config plus prompt steering.
    {
      id: "fx",
      displayName: "fx",
      binary: "fx",
      acpArgs: ["acp"],
      supportsMcp: true,
      supportsSteering: true,
      supportsSessionResume: true,
      hookSupported: false,
    },
    // Auth: Copilot sign-in. Hook plugin: poracode-status@copilot. `--yolo` is
    // added at launch when the approval policy is `never`.
    {
      id: "copilot",
      displayName: "GitHub Copilot",
      binary: "copilot",
      acpArgs: ["--acp", "--stdio"],
      supportsMcp: true,
      supportsSteering: false,
      supportsSessionResume: true,
      hookSupported: true,
    },
    // Auth: browser setup via `dsh web --port 0`. The packaged CLI ships an ACP
    // profile selected by `dsh acp`.
    {
      id: "deepseek",
      displayName: "DeepSeek Harness",
      binary: "dsh",
      acpArgs: ["acp"],
      supportsMcp: true,
      supportsSteering: false,
      supportsSessionResume: true,
      hookSupported: false,
    },
    // Auth: `command-code login`, COMMAND_CODE_API_KEY, or
    // ~/.commandcode/auth.json. Hook plugin: poracode-status@commandcode.
    {
      id: "commandcode",
      displayName: "Command Code",
      binary: "command-code",
      acpArgs: ["acp"],
      supportsMcp: true,
      supportsSteering: false,
      supportsSessionResume: true,
      hookSupported: true,
    },
    // Auth: Gemini sign-in. Hook plugin: poracode-status@gemini. `--skip-trust`
    // suppresses workspace-trust prompts for non-interactive ACP launches.
    {
      id: "gemini",
      displayName: "Gemini",
      binary: "gemini",
      acpArgs: ["--acp", "--skip-trust"],
      supportsMcp: true,
      supportsSteering: false,
      supportsSessionResume: true,
      hookSupported: true,
    },
    // Auth: `kimi acp --login`. Model/approval flags precede the `acp`
    // subcommand. Native MCP config is used outside WSL.
    {
      id: "kimi",
      displayName: "Kimi Code",
      binary: "kimi",
      acpArgs: ["acp"],
      supportsMcp: true,
      supportsSteering: false,
      supportsSessionResume: true,
      hookSupported: false,
    },
    // Runtime-extensible driver for user-registered ACP binaries. No fixed
    // executable or subcommand: each instance supplies `binary`/`args` in its
    // AgentInstanceConfig. Resume support defaults off and may be upgraded by
    // the capability probe; no hook plugin is installed.
    {
      id: "acp-generic",
      displayName: "Generic ACP",
      binary: "",
      acpArgs: [],
      supportsMcp: true,
      supportsSteering: false,
      supportsSessionResume: false,
      hookSupported: false,
    },
  ]);

/** Serialize the manifests for the Rust supervisor's manifest loader. */
export function exportAcpProviderManifestsJson(): string {
  return JSON.stringify(acpProviderManifestsSchema.parse(CLASS1_ACP_PROVIDER_MANIFESTS), null, 2);
}
