import { z } from "zod";
import { projectLocationSchema } from "./common";
import { pluginOverridesSchema, projectDraftConfigSchema } from "./config";
import { gitHubAccountRefSchema } from "./github";
import { mcpServerListSchema } from "./mcpServer";

export const projectActionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  command: z.string().min(1),
  icon: z.string().optional(),
});
export type ProjectAction = z.infer<typeof projectActionSchema>;

export const projectScriptsSchema = z.object({
  setupScript: z.string().optional(),
  cleanupScript: z.string().optional(),
  /** Gitignore-style patterns for ignored files to copy into new worktrees (e.g. `.env.*`). */
  worktreeCopyPatterns: z.array(z.string()).optional(),
  actions: z.array(projectActionSchema).default([]),
});
export type ProjectScripts = z.infer<typeof projectScriptsSchema>;

/**
 * Where git worktrees are created. `global` places them under a global root
 * (built-in default or a user-configured base); `project-relative` nests them
 * inside the project at `<project>/.poracode/worktrees`.
 */
export const worktreeStorageModeSchema = z.enum(["global", "project-relative"]);
export type WorktreeStorageMode = z.infer<typeof worktreeStorageModeSchema>;

/**
 * Per-project worktree-location override (mirrors {@link projectSearchSettingsSchema}).
 * Absent = inherit the global settings.
 */
export const projectWorktreeLocationSchema = z.object({
  /** Overrides the global worktree storage mode for this project. */
  mode: worktreeStorageModeSchema.optional(),
  /**
   * Custom worktree root for this project: a native path on native projects, a
   * Linux path on WSL projects. Only meaningful in `global` mode; ignored for
   * `project-relative`.
   */
  basePath: z.string().optional(),
});
export type ProjectWorktreeLocation = z.infer<typeof projectWorktreeLocationSchema>;

export const projectSearchSettingsSchema = z.object({
  /** When set, overrides the global `searchUseIgnoreFiles` for this project. */
  useIgnoreFiles: z.boolean().optional(),
  /**
   * Per-project glob overrides. A key with `true` adds an exclusion on top
   * of the global list; `false` disables an inherited default for this
   * project only.
   */
  exclude: z.record(z.string(), z.boolean()).optional(),
});
export type ProjectSearchSettings = z.infer<typeof projectSearchSettingsSchema>;

export const projectSchema = z.object({
  id: z.string().min(1),
  /** Server-owned identity for a transient project mirrored into a desktop client. */
  remoteServerId: z.string().min(1).optional(),
  remoteId: z.string().min(1).optional(),
  name: z.string().min(1),
  /**
   * Custom project icon. Absent or `"auto"` auto-detects an icon from the
   * project's files on the host; `"none"` disables auto-detection and uses the
   * fallback badge; `lucide:<name>` picks a bundled glyph; `file:<path>` points
   * at an image relative to the project folder.
   */
  icon: z.string().min(1).optional(),
  /**
   * Host-resolved portable `data:image/...;base64,...` URL (<= 64 KiB) for
   * auto-discovered or `file:` project icons. Derived and cached by the host so
   * desktop, web/PWA, remote paired hosts, iOS, and Android render the same
   * icon without local filesystem access. Additive within remote-v3.
   */
  iconDataUrl: z.string().min(1).optional(),
  location: projectLocationSchema,
  lastDraftConfig: projectDraftConfigSchema.optional(),
  scripts: projectScriptsSchema.optional(),
  searchSettings: projectSearchSettingsSchema.optional(),
  worktreeLocation: projectWorktreeLocationSchema.optional(),
  /**
   * Pinned base ref for new worktrees (for example `origin/main` or a local
   * branch). Absent = the repository's remote default branch, falling back to
   * the current checkout.
   */
  worktreeBaseBranch: z.string().min(1).optional(),
  /** Branch names shown first, in this order, in the project's branch pickers. */
  pinnedBranches: z.array(z.string().min(1)).optional(),
  /** Project MCP entries override global entries by name (case-insensitive). */
  mcpServers: mcpServerListSchema.optional(),
  /**
   * Per-project Agent Plugin switches keyed by manifest name. They sit between
   * the global `installedPlugins` state and a thread's own `pluginOverrides`
   * (thread wins), and are re-read at every launch. Absent = inherit.
   */
  pluginOverrides: pluginOverridesSchema.optional(),
  /**
   * GitHub account to scope `gh` Actions calls to. Absent = the supervisor
   * auto-detects the signed-in account that can see the repository.
   */
  ghAccount: gitHubAccountRefSchema.optional(),
  /**
   * Workspace this project belongs to (see `./workspace.ts`). Absent or dangling
   * means "unfiled" — such a project stays visible in every workspace.
   */
  workspaceId: z.string().optional(),
  disabled: z.boolean().optional(),
  createdAt: z.string().min(1),
});
export type Project = z.infer<typeof projectSchema>;
