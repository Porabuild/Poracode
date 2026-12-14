import {
  copyFile,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoadedPlugin, ProjectLocation, PromptSegment } from "@/shared/contracts";
import type { InstalledPlugins } from "@/shared/contracts/plugin";
import {
  installPlugin,
  setInstalledPluginEnabled,
  setPluginSkillEnabled,
} from "@/shared/plugins/catalog";
import { AGENT_PLUGINS_MANIFEST_SCHEMA_URL } from "@/shared/plugins/spec";
import { loadPluginFromDirectory } from "@/supervisor/plugins";
import type { AgentAdapter } from "../agents/base";
import { defaultFormatPromptSegments } from "../agents/base/promptSession";
import { createAgentRegistry } from "../agents/registry";
import { formatSkillInvocation } from "@/shared/promptContent";
import type { SkillsService } from "./SkillsService";
import { createSkillsServiceForTest } from "./SkillsService.testFixtures";
import { dropSkillSegmentsOnPolicyFailure } from "./pluginSkillPolicy";

/** Packages ship with the app; tests reuse the real manifests, not copies of them. */
const SHIPPED_PLUGINS_DIR = join(process.cwd(), "resources", "plugins");

async function writePluginPackage(root: string, name: string, skills: readonly string[]) {
  const dir = join(root, "plugins", name);
  const skillsDir = join(dir, "skills");
  await mkdir(skillsDir, { recursive: true });
  await copyFile(join(SHIPPED_PLUGINS_DIR, name, "plugin.json"), join(dir, "plugin.json"));
  for (const skill of skills) await writeSkill(join(skillsDir, skill), skill);
  const result = loadPluginFromDirectory(dir, "bundled");
  if (!result.plugin) {
    throw new Error(
      `${name} failed to load: ${result.diagnostics.map((d) => d.message).join("; ")}`,
    );
  }
  return { plugin: result.plugin, dir, skillsDir };
}

/**
 * A package that is never read from disk. Used by the WSL canonicalization tests,
 * which exercise path policy against a fixed Windows root.
 */
function fakePluginPackage(name: string, root: string, skills: readonly string[]): LoadedPlugin {
  return {
    name,
    source: "bundled",
    root,
    manifest: { $schema: AGENT_PLUGINS_MANIFEST_SCHEMA_URL, name, version: "1.0.0" },
    poracode: {
      category: "developer-tools",
      featured: false,
      communityMaintained: false,
      defaultEnabled: true,
      alwaysEnabled: false,
      nativePluginNames: [],
      builtInMcpServerIds: [],
      skills: {},
    },
    skills: skills.map((folder) => ({ folder, path: join(root, "skills", folder) })),
    mcpServers: [],
    diagnostics: [],
  };
}

async function writeSkill(path: string, name: string, description = `${name} description`) {
  await mkdir(path, { recursive: true });
  await writeFile(
    join(path, "SKILL.md"),
    `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${name}\n`,
    "utf8",
  );
}

describe("SkillsService", () => {
  let root: string;
  let home: string;
  let projectPath: string;
  let projectLocation: ProjectLocation;
  let service: SkillsService;
  let adapters: ReadonlyMap<string, AgentAdapter>;

  beforeEach(async () => {
    vi.stubEnv("PORACODE_BUNDLED_SKILLS_DIR", "");
    root = await mkdtemp(join(tmpdir(), "poracode-skills-"));
    home = join(root, "home");
    projectPath = join(root, "project");
    await mkdir(projectPath, { recursive: true });
    projectLocation = { kind: "windows", path: projectPath };
    const claude = {
      kind: "claude",
      label: "Claude Code",
      binary: "claude",
      capabilities: {
        presentationMode: "terminal",
        presentationModes: ["terminal", "gui"],
      },
      skillSupport: {
        roots: [
          {
            id: "claude",
            label: "Claude Code",
            globalPath: ".claude/skills",
            projectPath: ".claude/skills",
          },
        ],
        projectionRoots: [
          {
            id: "claude",
            label: "Claude Code",
            globalPath: ".claude/skills",
            projectPath: ".claude/skills",
          },
        ],
        invocation: "slash",
      },
    } as unknown as AgentAdapter;
    adapters = new Map([["claude", claude]]);
    service = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      env: {},
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("drops skill segments but preserves ordinary text when policy evaluation fails", () => {
    expect(
      dropSkillSegmentsOnPolicyFailure([
        { kind: "text", content: "keep this" },
        {
          kind: "skill",
          name: "disabled-plugin-skill",
          path: "C:\\plugins\\disabled\\skills\\blocked\\SKILL.md",
          invocation: "$blocked",
          provider: "Disabled plugin",
          scope: "global",
          pluginId: "disabled",
        },
      ]),
    ).toEqual([{ kind: "text", content: "keep this" }]);
  });

  it("discovers provider skills and imports a managed copy", async () => {
    const source = join(home, ".claude", "skills", "review");
    await writeSkill(source, "review", "Review changes");

    const before = await service.scan({ projectLocation });
    expect(before.skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "review",
          providerId: "claude",
          scope: "global",
          importState: "available",
        }),
      ]),
    );

    const result = await service.import({
      skills: [
        {
          sourcePath: source,
          destinationScope: "global",
          mode: "copy",
          replace: false,
          projectLocation,
        },
      ],
    });
    expect(result.imported).toEqual([join(home, ".agents", "skills", "review")]);
    expect(await readFile(join(result.imported[0]!, "SKILL.md"), "utf8")).toContain(
      "Review changes",
    );

    const after = await service.scan({ projectLocation });
    expect(
      after.skills.find((skill) => skill.providerId === "claude" && skill.name === "review"),
    ).toMatchObject({ importState: "already-imported" });
  });

  it("uses the bounded native scanner for local roots while preserving metadata validation", async () => {
    const sourceRoot = join(home, ".claude", "skills");
    const source = join(sourceRoot, "native-review");
    const content =
      "---\nname: native-review\ndescription: Native discovery\n---\n\n# Native review\n";
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "SKILL.md"), content, "utf8");
    const scannedRoots: string[] = [];
    const readRoots: string[] = [];
    const nativeService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      env: {},
      scanSkillRootPage: async (rootPath) => {
        scannedRoots.push(rootPath);
        return {
          entries:
            rootPath === sourceRoot
              ? [{ name: "native-review", directory: true, symlink: false }]
              : [],
          next_offset: null,
        };
      },
      readNativeSkillFile: async (rootPath, folderName) => {
        readRoots.push(rootPath);
        return rootPath === sourceRoot && folderName === "native-review"
          ? { state: "ok", content }
          : { state: "missing" };
      },
    });

    const result = await nativeService.scan({ projectLocation, agentKind: "claude" });
    expect(scannedRoots).toContain(sourceRoot);
    expect(readRoots).toContain(sourceRoot);
    expect(result.skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          folderName: "native-review",
          name: "native-review",
          description: "Native discovery",
          valid: true,
        }),
      ]),
    );
  });

  it("fails closed when the native local-root scanner is unavailable", async () => {
    const sourceRoot = join(home, ".claude", "skills");
    const source = join(sourceRoot, "native-unavailable");
    await writeSkill(source, "native-unavailable");
    const nativeService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      env: {},
      scanSkillRootPage: async () => {
        throw new Error("native scanner unavailable");
      },
    });

    const result = await nativeService.scan({ projectLocation, agentKind: "claude" });
    expect(
      result.skills.some((skill) => skill.folderName === "native-unavailable"),
    ).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: "claude",
          message: "native scanner unavailable",
        }),
      ]),
    );
  });

  it("does not read local skill files in TypeScript after a native read failure", async () => {
    const sourceRoot = join(home, ".claude", "skills");
    const source = join(sourceRoot, "native-read-error");
    await writeSkill(source, "native-read-error");
    const nativeService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      env: {},
      scanSkillRootPage: async (rootPath) => ({
        entries:
          rootPath === sourceRoot
            ? [{ name: "native-read-error", directory: true, symlink: false }]
            : [],
        next_offset: null,
      }),
      readNativeSkillFile: async () => {
        throw new Error("native file reader unavailable");
      },
    });

    const result = await nativeService.scan({ projectLocation, agentKind: "claude" });
    expect(
      result.skills.find((skill) => skill.folderName === "native-read-error"),
    ).toMatchObject({ valid: false, invalidReason: "read-error" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: join(sourceRoot, "native-read-error", "SKILL.md"),
          message: "native file reader unavailable",
        }),
      ]),
    );
  });

  it("imports Poracode-only skills without projecting them into provider folders", async () => {
    const source = join(home, ".claude", "skills", "private-review");
    await writeSkill(source, "private-review", "Private review");

    const result = await service.import({
      skills: [
        {
          sourcePath: source,
          destinationScope: "global",
          availability: "poracode",
          mode: "copy",
          replace: false,
          projectLocation,
        },
      ],
    });

    expect(result.imported).toEqual([join(home, ".poracode", "skills", "private-review")]);
    await expect(
      readFile(join(home, ".claude", "skills", "private-review", "SKILL.md"), "utf8"),
    ).resolves.toContain("Private review");
    await rm(source, { recursive: true, force: true });
    await service.prepareForLaunch(projectLocation, "claude");
    await expect(
      readFile(join(home, ".claude", "skills", "private-review", "SKILL.md"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const scan = await service.scan({ projectLocation, agentKind: "claude" });
    const privateSkill = scan.skills.find((skill) => skill.name === "private-review");
    expect(privateSkill).toMatchObject({
      providerId: "poracode",
      availability: "poracode",
      origin: "managed",
    });
    expect(scan.effectiveSkillIds).toContain(privateSkill!.id);

    const segment = {
      kind: "skill" as const,
      name: "private-review",
      path: privateSkill!.skillFilePath,
      invocation: "/private-review",
      provider: "Poracode only",
      scope: "global" as const,
    };
    await expect(
      service.buildTurnSkillInjection({
        agentKind: "claude",
        projectLocation,
        segments: [segment],
      }),
    ).resolves.toContain("Private review");
    await expect(
      service.rewriteTerminalSkillSegments({
        agentKind: "claude",
        projectLocation,
        segments: [segment],
      }),
    ).resolves.toEqual([
      {
        kind: "text",
        content: `Use the "private-review" agent skill: read ${privateSkill!.skillFilePath.replaceAll("\\", "/")} and follow its instructions.`,
      },
    ]);

    await writeSkill(
      join(home, ".agents", "skills", "private-review"),
      "private-review",
      "Shared review",
    );
    const duplicateScan = await service.scan({ projectLocation, agentKind: "claude" });
    expect(
      duplicateScan.skills.find((skill) => duplicateScan.effectiveSkillIds.includes(skill.id))
        ?.providerId,
    ).toBe("poracode");
  });

  it("stores project-scoped Poracode-only skills in .poracode/skills", async () => {
    const source = join(projectPath, ".claude", "skills", "project-private");
    await writeSkill(source, "project-private");

    const result = await service.import({
      skills: [
        {
          sourcePath: source,
          destinationScope: "project",
          availability: "poracode",
          mode: "copy",
          replace: false,
          projectLocation,
        },
      ],
    });

    expect(result.imported).toEqual([join(projectPath, ".poracode", "skills", "project-private")]);
  });

  it("reads folded YAML descriptions used by provider skills", async () => {
    const source = join(home, ".claude", "skills", "folded-description");
    await mkdir(source, { recursive: true });
    await writeFile(
      join(source, "SKILL.md"),
      "---\nname: folded-description\ndescription: >\n  Review changes and run tests.\n  Report actionable failures.\nmetadata:\n  owner: smoke\n---\n",
      "utf8",
    );

    const scan = await service.scan({ projectLocation });
    expect(scan.skills.find((skill) => skill.name === "folded-description")?.description).toBe(
      "Review changes and run tests. Report actionable failures.",
    );
  });

  it("keeps provider-native skills usable but prevents importing non-portable metadata", async () => {
    const source = join(home, ".claude", "skills", "Invalid_Name");
    await mkdir(source, { recursive: true });
    await writeFile(
      join(source, "SKILL.md"),
      "---\nname: Invalid_Name\ndescription: Invalid name\n---\n",
      "utf8",
    );

    const scan = await service.scan({ projectLocation });
    expect(scan.skills.find((skill) => skill.folderName === "Invalid_Name")).toMatchObject({
      valid: true,
      portable: false,
      invalidReason: "invalid-name",
    });
    await expect(
      service.import({
        skills: [
          {
            sourcePath: source,
            destinationScope: "global",
            mode: "copy",
            replace: false,
            projectLocation,
          },
        ],
      }),
    ).rejects.toThrow("Cannot import an invalid skill");
  });

  it("surfaces bundled read-only skills without copying them into provider roots", async () => {
    const bundledDir = join(root, "bundled-skills");
    await writeSkill(join(bundledDir, "skill-creator"), "skill-creator", "Create a new skill");
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      env: { PORACODE_BUNDLED_SKILLS_DIR: bundledDir },
    });

    const scan = await bundledService.scan({ projectLocation, agentKind: "claude" });
    const bundled = scan.skills.find((skill) => skill.name === "skill-creator");
    expect(bundled).toMatchObject({
      providerId: "poracode-built-in",
      providerGroupId: "poracode",
      providerGroupLabel: "Poracode",
      providerGroupOrder: -1,
      origin: "built-in",
      mutable: false,
      valid: true,
    });
    expect(scan.effectiveSkillIds).toContain(bundled!.id);

    await bundledService.prepareForLaunch(projectLocation, "claude");
    await expect(
      readFile(join(home, ".agents", "skills", "skill-creator", "SKILL.md"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      readFile(join(home, ".claude", "skills", "skill-creator", "SKILL.md"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("shows installed plugin skills as immutable owned contributions and honors disablement", async () => {
    const pkg = await writePluginPackage(root, "browser-tools", ["browser-control"]);
    // browser-tools wraps a built-in MCP server and ships inside the app, so it
    // counts as installed before the user touches anything.
    let installedPlugins: InstalledPlugins = {};
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => installedPlugins,
      readPlugins: () => [pkg.plugin],
    });

    const installedScan = await bundledService.scan({ projectLocation, agentKind: "claude" });
    const installedSkill = installedScan.skills.find((skill) => skill.name === "browser-control");
    expect(installedSkill).toMatchObject({
      id: expect.stringContaining(":plugin:browser-tools:browser-control"),
      providerId: "plugin:browser-tools",
      providerLabel: "Browser",
      origin: "plugin",
      pluginId: "browser-tools",
      pluginName: "Browser",
      enabled: true,
      mutable: false,
    });
    expect(installedScan.effectiveSkillIds).toContain(installedSkill!.id);

    installedPlugins = setPluginSkillEnabled(
      installedPlugins,
      pkg.plugin,
      "browser-control",
      false,
    );
    const disabledScan = await bundledService.scan({ projectLocation, agentKind: "claude" });
    const disabledSkill = disabledScan.skills.find((skill) => skill.name === "browser-control");
    expect(disabledSkill).toMatchObject({
      pluginId: "browser-tools",
      enabled: false,
      mutable: false,
    });
    expect(disabledScan.effectiveSkillIds).not.toContain(disabledSkill!.id);
  });

  it("filters bundled plugin skill segments against current installation state", async () => {
    const pkg = await writePluginPackage(root, "browser-tools", ["browser-control"]);
    let installedPlugins = installPlugin({}, pkg.plugin);
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => installedPlugins,
      readPlugins: () => [pkg.plugin],
      hostPlatform: "win32",
    });
    const textSegment = { kind: "text" as const, content: "Inspect this page." };
    const pluginSegment = {
      kind: "skill" as const,
      name: "browser-control",
      path: join(pkg.skillsDir, "browser-control", "SKILL.md"),
      invocation: "/browser-control",
      provider: "Browser",
      scope: "global" as const,
    };
    const segments = [textSegment, pluginSegment];

    expect(await bundledService.filterPluginSkillSegments(segments)).toBe(segments);

    installedPlugins = setPluginSkillEnabled(
      installedPlugins,
      pkg.plugin,
      "browser-control",
      false,
    );
    expect(await bundledService.filterPluginSkillSegments(segments)).toEqual([textSegment]);

    installedPlugins = setInstalledPluginEnabled(installPlugin({}, pkg.plugin), pkg.plugin, false);
    expect(await bundledService.filterPluginSkillSegments([pluginSegment])).toEqual([]);
    expect(
      await bundledService.filterPluginSkillSegments([pluginSegment], {
        pluginOverrides: { "browser-tools": true },
      }),
    ).toEqual([pluginSegment]);
    expect(installedPlugins["browser-tools"]?.enabled).toBe(false);
    const threadScan = await bundledService.scan({
      projectLocation,
      agentKind: "claude",
      pluginOverrides: { "browser-tools": true },
    });
    expect(threadScan.skills.find((entry) => entry.name === "browser-control")?.enabled).toBe(true);
    const defaultScan = await bundledService.scan({ projectLocation, agentKind: "claude" });
    expect(defaultScan.skills.find((entry) => entry.name === "browser-control")?.enabled).toBe(
      false,
    );

    installedPlugins = setInstalledPluginEnabled({}, pkg.plugin, false);
    expect(await bundledService.filterPluginSkillSegments([pluginSegment])).toEqual([]);
    expect(
      await bundledService.filterPluginSkillSegments([
        { ...pluginSegment, path: join(pkg.skillsDir, "Browser-Control", "SKILL.md") },
      ]),
    ).toEqual([]);
    expect(
      await bundledService.filterPluginSkillSegments([
        { ...pluginSegment, path: join(pkg.skillsDir, "browser-control", "nested", "SKILL.md") },
      ]),
    ).toEqual([]);
  });

  it("discovers adapted custom skill locations and applies the plugin's enablement policy", async () => {
    const directory = join(root, "plugins", "catalog-workflows");
    await mkdir(join(directory, ".claude-plugin"), { recursive: true });
    await writeFile(
      join(directory, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "catalog-workflows", skills: ["./custom/workflow"] }),
    );
    const skillPath = join(directory, "custom", "workflow");
    await writeSkill(skillPath, "custom-workflow");
    const plugin = loadPluginFromDirectory(directory, "user").plugin!;
    let installedPlugins = installPlugin({}, plugin);
    const catalogService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => installedPlugins,
      readPlugins: () => [plugin],
    });
    const segment: PromptSegment = {
      kind: "skill",
      name: "custom-workflow",
      path: join(skillPath, "SKILL.md"),
      invocation: "/custom-workflow",
      provider: "catalog-workflows",
      scope: "global",
    };
    expect(await catalogService.filterPluginSkillSegments([segment])).toEqual([]);
    installedPlugins = setInstalledPluginEnabled(installedPlugins, plugin, true);
    const scan = await catalogService.scan({ projectLocation, agentKind: "claude" });
    const skill = scan.skills.find((entry) => entry.name === "custom-workflow");
    expect(skill).toMatchObject({ pluginId: plugin.name, enabled: true, mutable: false });
    expect(scan.effectiveSkillIds).toContain(skill!.id);
    expect(await catalogService.filterPluginSkillSegments([segment])).toEqual([segment]);
    installedPlugins = setPluginSkillEnabled(installedPlugins, plugin, "workflow", false);
    expect(await catalogService.filterPluginSkillSegments([segment])).toEqual([]);
  });

  it("rejects undeclared skills with the same folder name under a custom skill's parent", async () => {
    const directory = join(root, "plugins", "catalog-workflows");
    await mkdir(join(directory, ".claude-plugin"), { recursive: true });
    await writeFile(
      join(directory, ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "catalog-workflows",
        skills: "./allowed",
      }),
    );
    const declared = join(directory, "skills", "review");
    const allowed = join(directory, "allowed");
    const undeclared = join(directory, "review");
    await writeSkill(declared, "declared-review");
    await writeSkill(allowed, "allowed-workflow");
    await writeSkill(undeclared, "undeclared-review");
    const plugin = loadPluginFromDirectory(directory, "user").plugin!;
    let installedPlugins = setInstalledPluginEnabled(installPlugin({}, plugin), plugin, true);
    const catalogService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => installedPlugins,
      readPlugins: () => [plugin],
    });
    const scan = await catalogService.scan({ projectLocation, agentKind: "claude" });
    expect(
      scan.skills.filter((entry) => entry.pluginId === plugin.name).map((entry) => entry.name),
    ).toEqual(expect.arrayContaining(["declared-review", "allowed-workflow"]));
    expect(scan.skills.some((entry) => entry.name === "undeclared-review")).toBe(false);
    const segments: PromptSegment[] = [declared, allowed, undeclared].map((path) => ({
      kind: "skill",
      name: "workflow",
      path: join(path, "SKILL.md"),
      invocation: "/workflow",
      provider: plugin.name,
      scope: "global",
    }));
    expect(await catalogService.filterPluginSkillSegments(segments)).toEqual(segments.slice(0, 2));
    installedPlugins = setPluginSkillEnabled(installedPlugins, plugin, "review", false);
    expect(await catalogService.filterPluginSkillSegments(segments)).toEqual([segments[1]]);
  });

  it("keeps root and nested declared skills isolated when packages share a scan parent", async () => {
    const plugins: LoadedPlugin[] = [];
    const segments: PromptSegment[] = [];
    for (const name of ["first", "second"]) {
      const directory = join(root, "plugins", name);
      await mkdir(join(directory, ".claude-plugin"), { recursive: true });
      await writeFile(
        join(directory, ".claude-plugin", "plugin.json"),
        JSON.stringify({
          name,
          skills: ".",
        }),
      );
      await writeSkill(directory, `${name}-root`);
      await writeSkill(join(directory, "skills", "review"), `${name}-review`);
      plugins.push(loadPluginFromDirectory(directory, "user").plugin!);
      for (const path of [directory, join(directory, "skills", "review")]) {
        segments.push({
          kind: "skill",
          name,
          path: join(path, "SKILL.md"),
          invocation: `/${name}`,
          provider: name,
          scope: "global",
        });
      }
    }
    const installedPlugins = Object.fromEntries(
      plugins.map((plugin) => [
        plugin.name,
        setInstalledPluginEnabled(installPlugin({}, plugin), plugin, true)[plugin.name]!,
      ]),
    );
    const catalogService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => installedPlugins,
      readPlugins: () => plugins,
    });
    const scan = await catalogService.scan({ projectLocation, agentKind: "claude" });
    expect(
      scan.skills
        .filter((entry) => entry.origin === "plugin")
        .map((entry) => entry.name)
        .sort(),
    ).toEqual(["first-review", "first-root", "second-review", "second-root"]);
    expect(await catalogService.filterPluginSkillSegments(segments)).toEqual(segments);
  });

  it("does not classify bundled-root links to outside skills as plugin skills", async ({
    skip,
  }) => {
    const pkg = await writePluginPackage(root, "browser-tools", []);
    const outsideSkillDir = join(root, "outside-browser-control");
    const linkedSkillDir = join(pkg.skillsDir, "browser-control");
    await writeSkill(outsideSkillDir, "browser-control");
    try {
      await symlink(
        outsideSkillDir,
        linkedSkillDir,
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (["EACCES", "ENOSYS", "ENOTSUP", "EPERM", "UNKNOWN"].includes(code ?? "")) {
        skip();
        return;
      }
      throw error;
    }

    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => ({}),
      readPlugins: () => [pkg.plugin],
      hostPlatform: "win32",
    });
    const segment = {
      kind: "skill" as const,
      name: "browser-control",
      path: join(linkedSkillDir, "SKILL.md"),
      invocation: "/browser-control",
      provider: "Browser",
      scope: "global" as const,
    };

    expect(await bundledService.filterPluginSkillSegments([segment])).toEqual([segment]);
  });

  it.runIf(process.platform === "win32")(
    "filters Windows namespace and Volume GUID aliases for disabled plugin skills",
    async () => {
      const pkg = await writePluginPackage(root, "browser-tools", ["browser-control"]);
      const junction = join(pkg.skillsDir, "browser-alias");
      await symlink(join(pkg.skillsDir, "browser-control"), junction, "junction");
      const bundledService = createSkillsServiceForTest({
        adapters,
        homeDirectory: () => home,
        readInstalledPlugins: () => setInstalledPluginEnabled({}, pkg.plugin, false),
        readPlugins: () => [pkg.plugin],
        hostPlatform: "win32",
      });
      const pluginPath = join(pkg.skillsDir, "browser-control", "SKILL.md");
      const driveRoot = parse(pluginPath).root;
      const volumeRoot = execFileSync("mountvol", [driveRoot, "/L"], {
        encoding: "utf8",
      }).trim();
      const volumePath = `${volumeRoot}${pluginPath.slice(driveRoot.length)}`;

      const results = await Promise.all(
        [`\\\\?\\${pluginPath}`, volumePath, join(junction, "SKILL.md")].map((path) =>
          bundledService.filterPluginSkillSegments([
            {
              kind: "skill",
              name: "browser-control",
              path,
              invocation: "/browser-control",
              provider: "Browser",
              scope: "global",
            },
          ]),
        ),
      );
      expect(results).toEqual([[], [], []]);
    },
  );

  it("keeps Computer Use plugin skills on supported Linux hosts", async () => {
    const pkg = await writePluginPackage(root, "computer-use", ["computer-use"]);
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => installPlugin({}, pkg.plugin),
      readPlugins: () => [pkg.plugin],
      hostPlatform: "linux",
    });

    expect(
      (await bundledService.scan({ projectLocation, agentKind: "claude" })).skills.find(
        (skill) => skill.name === "computer-use",
      ),
    ).toMatchObject({ pluginId: "computer-use", enabled: true });

    const segment = {
      kind: "skill" as const,
      name: "computer-use",
      path: join(pkg.skillsDir, "computer-use", "SKILL.md"),
      invocation: "/computer-use",
      provider: "Computer Use",
      scope: "global" as const,
    };
    expect(await bundledService.filterPluginSkillSegments([segment])).toEqual([segment]);
  });

  it("filters plugin skills whose companion apps cannot run in WSL projects", async () => {
    const chrome = await writePluginPackage(root, "chrome-tools", ["chrome-control"]);
    const computerUse = await writePluginPackage(root, "computer-use", ["computer-use"]);
    const installedPlugins = [chrome.plugin, computerUse.plugin].reduce(installPlugin, {});
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => installedPlugins,
      readPlugins: () => [chrome.plugin, computerUse.plugin],
      hostPlatform: "win32",
    });
    const wslProject = {
      kind: "wsl" as const,
      distro: "Ubuntu",
      linuxPath: "/repo",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
    };

    expect(
      await bundledService.filterPluginSkillSegments(
        [
          {
            kind: "skill",
            name: "chrome-control",
            path: join(chrome.skillsDir, "chrome-control", "SKILL.md"),
            invocation: "/chrome-control",
            provider: "Chrome",
            scope: "global",
          },
          {
            kind: "skill",
            name: "computer-use",
            path: join(computerUse.skillsDir, "computer-use", "SKILL.md"),
            invocation: "/computer-use",
            provider: "Computer Use",
            scope: "global",
          },
        ],
        { projectLocation: wslProject },
      ),
    ).toEqual([]);
  });

  it("canonicalizes WSL aliases before applying bundled plugin policy", async () => {
    const pluginRoot = "E:\\Poracode\\resources\\plugins\\browser-tools";
    const pluginWslSkillsRoot = "/mnt/e/Poracode/resources/plugins/browser-tools/skills";
    const plugin = fakePluginPackage("browser-tools", pluginRoot, ["browser-control"]);
    const wslProject: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/repo",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
    };
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => ({}),
      readPlugins: () => [plugin],
      hostPlatform: "win32",
      resolveHostPathForWsl: async () => pluginWslSkillsRoot,
      resolveWslWindowsPaths: async () => [],
      resolveWslRealPaths: async (_distro, paths) =>
        paths.map((path) =>
          path === "/tmp/plugin-alias/SKILL.md"
            ? `${pluginWslSkillsRoot}/browser-control/SKILL.md`
            : path === "/tmp/mixed-case-alias/SKILL.md"
              ? "/MNT/E/PORACODE/RESOURCES/PLUGINS/BROWSER-TOOLS/SKILLS/BROWSER-CONTROL/SKILL.MD"
              : path,
        ),
    });
    const pluginAlias = {
      kind: "skill" as const,
      name: "anything",
      path: "/tmp/plugin-alias/SKILL.md",
      invocation: "/anything",
      provider: "User",
      scope: "global" as const,
    };
    const userSkill = {
      ...pluginAlias,
      path: "/home/alice/.agents/skills/anything/SKILL.md",
    };
    const mixedCaseAlias = {
      ...pluginAlias,
      path: "/tmp/mixed-case-alias/SKILL.md",
    };

    expect(
      await bundledService.filterPluginSkillSegments([pluginAlias], {
        projectLocation: wslProject,
      }),
    ).toEqual([]);
    expect(
      await bundledService.filterPluginSkillSegments([mixedCaseAlias], {
        projectLocation: wslProject,
      }),
    ).toEqual([]);
    expect(
      await bundledService.filterPluginSkillSegments([userSkill], {
        projectLocation: wslProject,
      }),
    ).toEqual([userSkill]);
  });

  it("keeps an enabled plugin skill matched through the /mnt fallback", async () => {
    // `wslpath -w` is unavailable here, so containment falls back to comparing
    // the case-insensitive `/mnt` paths. That comparison must not leak its
    // case folding into the relative path, or `SKILL.md` stops matching and an
    // enabled skill is silently stripped from the prompt.
    const pluginRoot = "E:\\Poracode\\resources\\plugins\\browser-tools";
    const pluginWslSkillsRoot = "/mnt/e/Poracode/resources/plugins/browser-tools/skills";
    const plugin = fakePluginPackage("browser-tools", pluginRoot, ["browser-control"]);
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => installPlugin({}, plugin),
      readPlugins: () => [plugin],
      hostPlatform: "win32",
      resolveHostPathForWsl: async () => pluginWslSkillsRoot,
      resolveWslWindowsPaths: async () => [],
      resolveWslRealPaths: async (_distro, paths) =>
        paths.map((path) =>
          path === "/tmp/plugin-alias/SKILL.md"
            ? `${pluginWslSkillsRoot}/browser-control/SKILL.md`
            : path,
        ),
    });
    const pluginAlias = {
      kind: "skill" as const,
      name: "browser-control",
      path: "/tmp/plugin-alias/SKILL.md",
      invocation: "/browser-control",
      provider: "Browser",
      scope: "global" as const,
    };

    expect(
      await bundledService.filterPluginSkillSegments([pluginAlias], {
        projectLocation: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/repo",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
        },
      }),
    ).toEqual([pluginAlias]);
  });

  it("fails closed per segment when a WSL skill path cannot be canonicalized", async () => {
    // The distro cannot translate the plugin roots (no /mnt automount, distro
    // still starting, transient wsl.exe failure). Rejecting every WSL segment
    // here would silently strip the user's own distro-local skills, so only
    // paths that lexically sit under a plugin root are dropped.
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => ({}),
      readPlugins: () => [
        fakePluginPackage("browser-tools", "E:\\Poracode\\resources\\plugins\\browser-tools", [
          "browser-control",
        ]),
      ],
      hostPlatform: "win32",
      resolveHostPathForWsl: async () => undefined,
    });
    const wslProject = {
      kind: "wsl" as const,
      distro: "Ubuntu",
      linuxPath: "/repo",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
    };
    const userSkill = {
      kind: "skill" as const,
      name: "review",
      path: "/home/alice/.agents/skills/review/SKILL.md",
      invocation: "/review",
      provider: "User",
      scope: "global" as const,
    };
    const pluginSkill = {
      ...userSkill,
      name: "browser-control",
      path: "/mnt/e/Poracode/resources/plugins/browser-tools/skills/browser-control/SKILL.md",
      invocation: "/browser-control",
    };

    expect(
      await bundledService.filterPluginSkillSegments([userSkill], { projectLocation: wslProject }),
    ).toEqual([userSkill]);
    expect(
      await bundledService.filterPluginSkillSegments([pluginSkill], {
        projectLocation: wslProject,
      }),
    ).toEqual([]);
  });

  it("groups Codex built-ins with Codex provider skills", async () => {
    const codex = {
      kind: "codex",
      label: "Codex",
      binary: "codex",
      capabilities: {},
      skillSupport: {
        roots: [
          {
            id: "codex",
            label: "Codex",
            globalPath: ".codex/skills",
            builtInPath: ".system",
          },
        ],
        invocation: "dollar",
      },
    } as unknown as AgentAdapter;
    const codexService = createSkillsServiceForTest({
      adapters: new Map([["codex", codex]]),
      homeDirectory: () => home,
    });
    await writeSkill(join(home, ".codex", "skills", "review"), "review");
    await writeSkill(join(home, ".codex", "skills", ".system", "openai-docs"), "openai-docs");

    const scan = await codexService.scan({ projectLocation });
    expect(scan.skills.find((skill) => skill.name === "review")).toMatchObject({
      providerId: "codex",
      providerLabel: "Codex",
      origin: "external",
    });
    expect(scan.skills.find((skill) => skill.name === "openai-docs")).toMatchObject({
      providerId: "codex-built-in",
      providerLabel: "Codex built-ins",
      providerGroupId: "codex",
      providerGroupLabel: "Codex",
      origin: "built-in",
    });
  });

  it("assigns every provider root to its adapter section", async () => {
    const opencode = {
      kind: "opencode",
      label: "OpenCode",
      binary: "opencode",
      capabilities: {},
      skillSupport: {
        roots: [
          {
            id: "opencode",
            label: "OpenCode",
            globalPath: ".config/opencode/skills",
            builtInPath: ".system",
          },
          {
            id: "opencode-singular",
            label: "OpenCode legacy",
            globalPath: ".config/opencode/skill",
          },
        ],
        invocation: "prompt",
      },
    } as unknown as AgentAdapter;
    const opencodeService = createSkillsServiceForTest({
      adapters: new Map([["opencode", opencode]]),
      homeDirectory: () => home,
    });
    await writeSkill(join(home, ".config", "opencode", "skills", "review"), "review");
    await writeSkill(
      join(home, ".config", "opencode", "skills", ".system", "provider-help"),
      "provider-help",
    );
    await writeSkill(join(home, ".config", "opencode", "skill", "legacy"), "legacy");

    const scan = await opencodeService.scan({ projectLocation });
    expect(
      scan.skills
        .filter((skill) => skill.providerId.startsWith("opencode"))
        .map((skill) => ({
          providerId: skill.providerId,
          providerGroupId: skill.providerGroupId,
          providerGroupLabel: skill.providerGroupLabel,
        }))
        .toSorted((left, right) => left.providerId.localeCompare(right.providerId)),
    ).toEqual([
      {
        providerId: "opencode",
        providerGroupId: "opencode",
        providerGroupLabel: "OpenCode",
      },
      {
        providerId: "opencode-built-in",
        providerGroupId: "opencode",
        providerGroupLabel: "OpenCode",
      },
      {
        providerId: "opencode-singular",
        providerGroupId: "opencode",
        providerGroupLabel: "OpenCode",
      },
    ]);

    const activeScan = await opencodeService.scan({
      projectLocation,
      agentKind: "opencode",
    });
    const builtIn = activeScan.skills.find((skill) => skill.name === "provider-help")!;
    expect(activeScan.effectiveSkillIds).toContain(builtIn.id);
  });

  it.each(["1.2.1", "1.5.0", "1.6.0", "1.7.0", "1.8.0"])(
    "uses updated user Crossagents skills over bundled %s",
    async (version) => {
      const pkg = await writePluginPackage(root, "subagent-delegation", [
        "subagent-delegation",
        "parallel-review",
      ]);
      pkg.plugin.manifest.version = version;
      for (const name of ["subagent-delegation", "parallel-review"]) {
        const destination = join(home, ".agents", "skills", name);
        await mkdir(destination, { recursive: true });
        await copyFile(
          join(SHIPPED_PLUGINS_DIR, "subagent-delegation", "skills", name, "SKILL.md"),
          join(destination, "SKILL.md"),
        );
      }
      const pluginService = createSkillsServiceForTest({
        adapters,
        homeDirectory: () => home,
        readPlugins: () => [pkg.plugin],
        readInstalledPlugins: () => installPlugin({}, pkg.plugin),
      });
      const scan = await pluginService.scan({ projectLocation, agentKind: "claude" });
      for (const name of ["subagent-delegation", "parallel-review"]) {
        const winner = scan.skills.find(
          (skill) => skill.name === name && scan.effectiveSkillIds.includes(skill.id),
        );
        expect(winner?.providerId).toBe("agents");
        expect(await readFile(winner!.skillFilePath, "utf8")).toBe(
          await readFile(
            join(SHIPPED_PLUGINS_DIR, "subagent-delegation", "skills", name, "SKILL.md"),
            "utf8",
          ),
        );
      }
    },
  );

  it("prefers a managed skill over a bundled skill with the same name", async () => {
    const bundledDir = join(root, "bundled-skills");
    await writeSkill(join(bundledDir, "skill-creator"), "skill-creator", "Bundled copy");
    await writeSkill(
      join(home, ".agents", "skills", "skill-creator"),
      "skill-creator",
      "User copy",
    );
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      env: { PORACODE_BUNDLED_SKILLS_DIR: bundledDir },
    });

    const scan = await bundledService.scan({ projectLocation, agentKind: "claude" });
    const effective = scan.skills.filter((skill) => scan.effectiveSkillIds.includes(skill.id));
    const winner = effective.find((skill) => skill.name === "skill-creator");
    expect(winner?.providerId).toBe("agents");

    await bundledService.prepareForLaunch(projectLocation, "claude");
    expect(
      await readFile(join(home, ".claude", "skills", "skill-creator", "SKILL.md"), "utf8"),
    ).toContain("User copy");
  });

  it("keeps plugin skills as the final fallback when provider precedence omits agents", async () => {
    const pkg = await writePluginPackage(root, "browser-tools", ["browser-control"]);
    await writeSkill(
      join(home, ".agents", "skills", "browser-control"),
      "browser-control",
      "User copy",
    );
    const adapter = {
      kind: "factory-like",
      label: "Factory-like",
      binary: "factory-like",
      capabilities: {},
      skillSupport: {
        roots: [{ id: "factory", label: "Factory", globalPath: ".factory/skills" }],
        invocation: "slash",
        precedence: { global: ["factory"] },
      },
    } as unknown as AgentAdapter;
    const pluginService = createSkillsServiceForTest({
      adapters: new Map([[adapter.kind, adapter]]),
      homeDirectory: () => home,
      readInstalledPlugins: () => installPlugin({}, pkg.plugin),
      readPlugins: () => [pkg.plugin],
    });

    const scan = await pluginService.scan({
      projectLocation,
      agentKind: adapter.kind,
    });
    const winner = scan.skills.find(
      (skill) => skill.name === "browser-control" && scan.effectiveSkillIds.includes(skill.id),
    );
    expect(winner?.providerId).toBe("agents");
  });

  describe.each(createAgentRegistry().map((adapter) => [adapter.kind, adapter] as const))(
    "delivers an inline portable skill through %s in both presentations",
    (kind, adapter) => {
      const arrange = async () => {
        const skillDirectory = join(home, ".poracode", "skills", "inline-review");
        await writeSkill(skillDirectory, "inline-review");
        const providerService = createSkillsServiceForTest({
          adapters: new Map([[kind, adapter]]),
          homeDirectory: () => home,
          env: {},
        });
        const skillPath = join(skillDirectory, "SKILL.md");
        const segments: PromptSegment[] = [
          { kind: "text", content: "Please " },
          {
            kind: "skill",
            name: "inline-review",
            path: skillPath,
            invocation: formatSkillInvocation(
              adapter.skillSupport?.invocation ?? "prompt",
              "inline-review",
            ),
            provider: adapter.label,
            scope: "global",
          },
          { kind: "text", content: " before answering." },
        ];
        return { providerService, segments, skillDirectory, skillPath };
      };

      it("inlines the exact portable skill block for the GUI presentation", async () => {
        const { providerService, segments, skillDirectory } = await arrange();
        const dir = skillDirectory.replaceAll("\\", "/");
        await expect(
          providerService.buildTurnSkillInjection({
            agentKind: kind,
            projectLocation,
            segments,
          }),
        ).resolves.toBe(
          `The user invoked the following agent skill(s) for this request. Follow each skill's instructions. File paths referenced inside a skill are relative to its "dir" attribute.

<skill name="inline-review" dir=${JSON.stringify(dir)}>
---
name: "inline-review"
description: "inline-review description"
---

# inline-review
</skill>`,
        );
      });

      it("rewrites the portable skill as a path hint in the terminal prompt", async () => {
        const { providerService, segments, skillPath } = await arrange();
        const terminalSegments = await providerService.rewriteTerminalSkillSegments({
          agentKind: kind,
          projectLocation,
          segments,
        });
        const hintPath = skillPath.replaceAll("\\", "/");
        const hint = `Use the "inline-review" agent skill: read ${hintPath} and follow its instructions.`;
        expect(terminalSegments).toEqual([
          { kind: "text", content: "Please " },
          { kind: "text", content: hint },
          { kind: "text", content: " before answering." },
        ]);
        const prompt = (adapter.formatPromptSegments ?? defaultFormatPromptSegments)(
          terminalSegments,
        );
        expect(prompt).toBe(`Please ${hint} before answering.`);
      });
    },
  );

  it("inlines SKILL.md instructions only for skills outside the provider's native roots", async () => {
    await writeSkill(
      join(home, ".agents", "skills", "portable"),
      "portable",
      "Portable instructions",
    );
    await writeSkill(join(home, ".claude", "skills", "native"), "native", "Native instructions");
    const displayHome = home.replaceAll("\\", "/");

    const injected = await service.buildTurnSkillInjection({
      agentKind: "claude",
      projectLocation,
      segments: [
        { kind: "text", content: "run it" },
        {
          kind: "skill",
          name: "portable",
          path: `${displayHome}/.agents/skills/portable/SKILL.md`,
          invocation: "/portable",
          provider: "Shared agents",
          scope: "global",
        },
      ],
    });
    expect(injected).toContain('<skill name="portable"');
    expect(injected).toContain("Portable instructions");

    const native = await service.buildTurnSkillInjection({
      agentKind: "claude",
      projectLocation,
      segments: [
        {
          kind: "skill",
          name: "native",
          path: `${displayHome}/.claude/skills/native/SKILL.md`,
          invocation: "/native",
          provider: "Claude Code",
          scope: "global",
        },
      ],
    });
    expect(native).toBeUndefined();
  });

  it("inlines a portable WSL skill whose path resolves to a Windows drive", async () => {
    const wslRoot = join(root, "wsl-inline-symlink");
    const windowsSkill = join(root, "windows-skill", "SKILL.md");
    const linuxSkill = "/home/alice/.agents/skills/portable/SKILL.md";
    const mntSkill = "/mnt/c/Users/alice/.agents/skills/portable/SKILL.md";
    await mkdir(dirname(windowsSkill), { recursive: true });
    await writeFile(
      windowsSkill,
      "---\nname: portable\ndescription: Portable instructions\n---\n\nWindows-backed instructions\n",
    );
    const wslService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      resolveWslHome: async () => "/home/alice",
      resolveWslRealPaths: async (_distro, paths) =>
        paths.map((path) => (path === linuxSkill ? mntSkill : path)),
      resolveWslWindowsPaths: async (_distro, paths) =>
        paths.map((path) => (path === mntSkill ? windowsSkill : undefined)),
      wslFsPath: (_distro, linuxPath) => join(wslRoot, ...linuxPath.split("/").filter(Boolean)),
    });
    const injected = await wslService.buildTurnSkillInjection({
      agentKind: "claude",
      projectLocation: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/work/project",
        uncPath: projectPath,
      },
      segments: [
        {
          kind: "skill",
          name: "portable",
          path: linuxSkill,
          invocation: "/portable",
          provider: "Shared agents",
          scope: "global",
        },
      ],
    });
    expect(injected).toContain("Windows-backed instructions");
  });

  it("leaves a plugin invocation to the provider when its native package is enabled", async () => {
    const pkg = await writePluginPackage(root, "browser-tools", ["browser-control"]);
    const nativeService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => installPlugin({}, pkg.plugin),
      readPlugins: () => [pkg.plugin],
    });
    const segment = {
      kind: "skill" as const,
      name: "browser-control",
      path: join(pkg.skillsDir, "browser-control", "SKILL.md"),
      invocation: "/browser-control",
      provider: "Browser",
      scope: "global" as const,
      pluginId: "browser-tools",
      pluginName: "Browser",
    };
    const nativePlugins = [{ name: "browser", root: join(root, "native-browser") }];

    await expect(
      nativeService.filterPluginSkillSegments([segment], {
        agentKind: "claude",
        projectLocation,
        nativePlugins,
      }),
    ).resolves.toEqual([
      {
        ...segment,
        name: "control-in-app-browser",
        path: join(root, "native-browser", "skills", "control-in-app-browser", "SKILL.md"),
        invocation: "/control-in-app-browser",
      },
    ]);

    await expect(
      nativeService.buildTurnSkillInjection({
        agentKind: "claude",
        projectLocation,
        nativePlugins,
        segments: [segment],
      }),
    ).resolves.toBeUndefined();
    await expect(
      nativeService.rewriteTerminalSkillSegments({
        agentKind: "claude",
        projectLocation,
        nativePlugins,
        segments: [segment],
      }),
    ).resolves.toEqual([segment]);
  });

  it("maps specialized plugin skills to their native equivalents", async () => {
    const pkg = await writePluginPackage(root, "github", ["github", "ci-debug"]);
    const nativeService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      readInstalledPlugins: () => installPlugin({}, pkg.plugin),
      readPlugins: () => [pkg.plugin],
    });
    const segment = {
      kind: "skill" as const,
      name: "ci-debug",
      path: join(pkg.skillsDir, "ci-debug", "SKILL.md"),
      invocation: "/ci-debug",
      provider: "GitHub",
      scope: "global" as const,
      pluginId: "github",
      pluginName: "GitHub",
    };
    const nativePlugins = [{ name: "github", root: join(root, "native-github") }];

    await expect(
      nativeService.filterPluginSkillSegments([segment], {
        agentKind: "claude",
        projectLocation,
        nativePlugins,
      }),
    ).resolves.toEqual([
      {
        ...segment,
        name: "gh-fix-ci",
        path: join(root, "native-github", "skills", "gh-fix-ci", "SKILL.md"),
        invocation: "/gh-fix-ci",
      },
    ]);
  });

  it("maps each skill in a combined plugin to its owning native package", async () => {
    const pkg = await writePluginPackage(root, "outlook", ["outlook-email", "outlook-calendar"]);
    const nativeService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      // outlook ships default-disabled, so the user's enable is part of the setup.
      readInstalledPlugins: () =>
        setInstalledPluginEnabled(installPlugin({}, pkg.plugin), pkg.plugin, true),
      readPlugins: () => [pkg.plugin],
    });
    const segment = {
      kind: "skill" as const,
      name: "outlook-calendar",
      path: join(pkg.skillsDir, "outlook-calendar", "SKILL.md"),
      invocation: "/outlook-calendar",
      provider: "Outlook",
      scope: "global" as const,
      pluginId: "outlook",
      pluginName: "Outlook",
    };
    const nativePlugins = [
      { name: "outlook-email", root: join(root, "native-outlook-email") },
      { name: "outlook-calendar", root: join(root, "native-outlook-calendar") },
    ];

    await expect(
      nativeService.filterPluginSkillSegments([segment], {
        agentKind: "claude",
        projectLocation,
        nativePlugins,
      }),
    ).resolves.toEqual([
      {
        ...segment,
        path: join(root, "native-outlook-calendar", "skills", "outlook-calendar", "SKILL.md"),
      },
    ]);
  });

  it("skips injection for providers that natively read .agents/skills", async () => {
    await writeSkill(join(home, ".agents", "skills", "portable"), "portable", "Portable body");
    const bundledDir = join(root, "bundled-skills");
    await writeSkill(join(bundledDir, "skill-creator"), "skill-creator", "Bundled body");
    // Mirrors cursor/grok/opencode/copilot: `.agents/skills` is a native root.
    const agentsReader = {
      kind: "reader",
      label: "Reader",
      binary: "reader",
      capabilities: {},
      skillSupport: {
        roots: [
          { id: "reader", label: "Reader", globalPath: ".reader/skills" },
          {
            id: "agents",
            label: "Shared agent skills",
            globalPath: ".agents/skills",
            projectPath: ".agents/skills",
          },
        ],
        invocation: "slash",
      },
    } as unknown as AgentAdapter;
    const readerService = createSkillsServiceForTest({
      adapters: new Map([["reader", agentsReader]]),
      homeDirectory: () => home,
      env: { PORACODE_BUNDLED_SKILLS_DIR: bundledDir },
    });
    const displayHome = home.replaceAll("\\", "/");

    // Managed skill: the provider reads `.agents/skills` itself — no inline.
    expect(
      await readerService.buildTurnSkillInjection({
        agentKind: "reader",
        projectLocation,
        segments: [
          {
            kind: "skill",
            name: "portable",
            path: `${displayHome}/.agents/skills/portable/SKILL.md`,
            invocation: "/portable",
            provider: "Shared agents",
            scope: "global",
          },
        ],
      }),
    ).toBeUndefined();

    // Bundled skills stay app-private, so even a shared-root reader needs the
    // selected skill instructions inlined.
    expect(
      await readerService.buildTurnSkillInjection({
        agentKind: "reader",
        projectLocation,
        segments: [
          {
            kind: "skill",
            name: "skill-creator",
            path: `${bundledDir.replaceAll("\\", "/")}/skill-creator/SKILL.md`,
            invocation: "/skill-creator",
            provider: "Poracode built-ins",
            scope: "global",
          },
        ],
      }),
    ).toContain("Bundled body");
  });

  it("does not mirror bundled skills into .agents/skills or touch user copies", async () => {
    const bundledDir = join(root, "bundled-skills");
    await writeSkill(join(bundledDir, "skill-creator"), "skill-creator", "Bundled body");
    await writeSkill(join(bundledDir, "changelog"), "changelog", "Bundled changelog");
    // User-owned managed skill with the same name — must never be overwritten.
    await writeSkill(join(home, ".agents", "skills", "changelog"), "changelog", "User changelog");
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      env: { PORACODE_BUNDLED_SKILLS_DIR: bundledDir },
    });

    await bundledService.prepareForLaunch(projectLocation, "claude");

    await expect(
      readFile(join(home, ".agents", "skills", "skill-creator", "SKILL.md"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    // The user's same-name skill is authoritative.
    expect(
      await readFile(join(home, ".agents", "skills", "changelog", "SKILL.md"), "utf8"),
    ).toContain("User changelog");
    const scan = await bundledService.scan({ projectLocation, agentKind: "claude" });
    expect(
      scan.skills.filter((skill) => skill.name === "skill-creator").map((s) => s.providerId),
    ).toEqual(["poracode-built-in"]);
  });

  it("removes stale bundled projections left in shared skill folders", async () => {
    const bundledDir = join(root, "bundled-skills");
    await writeSkill(join(bundledDir, "skill-creator"), "skill-creator", "Bundled body");
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      env: { PORACODE_BUNDLED_SKILLS_DIR: bundledDir },
    });
    const mirrored = join(home, ".agents", "skills", "skill-creator");
    const disabledDir = join(home, ".agents", "skills.poracode-disabled");
    const disabledMirror = join(disabledDir, "skill-creator");
    for (const path of [mirrored, disabledMirror]) {
      await writeSkill(path, "skill-creator", "Stale projection");
      await writeFile(
        join(path, ".poracode-skill.json"),
        JSON.stringify({
          version: 1,
          mode: "projection",
          sourcePath: join(bundledDir, "skill-creator"),
          sourceHash: "stale",
        }),
        "utf8",
      );
    }

    await bundledService.prepareForLaunch(projectLocation, "claude");
    await expect(readFile(join(mirrored, "SKILL.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(join(disabledMirror, "SKILL.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rewrites terminal skill segments to path hints only when the CLI can't resolve them", async () => {
    const bundledDir = join(root, "bundled-skills");
    await writeSkill(join(bundledDir, "skill-creator"), "skill-creator", "Bundled body");
    await writeSkill(join(home, ".agents", "skills", "portable"), "portable", "Portable body");
    const bundledService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      env: { PORACODE_BUNDLED_SKILLS_DIR: bundledDir },
    });
    const displayHome = home.replaceAll("\\", "/");
    const bundledSegment = {
      kind: "skill" as const,
      name: "skill-creator",
      path: `${bundledDir.replaceAll("\\", "/")}/skill-creator/SKILL.md`,
      invocation: "/skill-creator",
      provider: "Poracode built-ins",
      scope: "global" as const,
    };

    // Claude CLI: bundled skill isn't natively resolvable → path hint at the
    // app-private bundled location.
    const rewritten = await bundledService.rewriteTerminalSkillSegments({
      agentKind: "claude",
      projectLocation,
      segments: [bundledSegment, { kind: "text", content: " Create one." }],
    });
    expect(rewritten[0]).toEqual({
      kind: "text",
      content: `Use the "skill-creator" agent skill: read ${bundledDir.replaceAll("\\", "/")}/skill-creator/SKILL.md and follow its instructions.`,
    });
    expect(rewritten[1]).toEqual({ kind: "text", content: " Create one." });

    // Claude CLI: managed skills are projected into `.claude/skills` → the
    // typed `/portable` resolves natively, segment untouched.
    const managedSegment = {
      kind: "skill" as const,
      name: "portable",
      path: `${displayHome}/.agents/skills/portable/SKILL.md`,
      invocation: "/portable",
      provider: "Shared agents",
      scope: "global" as const,
    };
    const nativeSegments = [managedSegment];
    expect(
      await bundledService.rewriteTerminalSkillSegments({
        agentKind: "claude",
        projectLocation,
        segments: nativeSegments,
      }),
    ).toBe(nativeSegments);

    // A shared-root reader cannot discover app-private bundled skills either.
    const reader = {
      kind: "reader",
      label: "Reader",
      binary: "reader",
      capabilities: {},
      skillSupport: {
        roots: [
          {
            id: "agents",
            label: "Shared agent skills",
            globalPath: ".agents/skills",
            projectPath: ".agents/skills",
          },
        ],
        invocation: "slash",
      },
    } as unknown as AgentAdapter;
    const readerService = createSkillsServiceForTest({
      adapters: new Map([["reader", reader]]),
      homeDirectory: () => home,
      env: { PORACODE_BUNDLED_SKILLS_DIR: bundledDir },
    });
    expect(
      await readerService.rewriteTerminalSkillSegments({
        agentKind: "reader",
        projectLocation,
        segments: [bundledSegment],
      }),
    ).toEqual([
      {
        kind: "text",
        content: `Use the "skill-creator" agent skill: read ${bundledDir.replaceAll("\\", "/")}/skill-creator/SKILL.md and follow its instructions.`,
      },
    ]);
  });

  it("uses provider-declared scope and root precedence", async () => {
    const precedenceAdapter = {
      kind: "precedence",
      label: "Precedence",
      binary: "precedence",
      capabilities: {},
      skillSupport: {
        roots: [
          { id: "first", label: "First", globalPath: ".first/skills" },
          { id: "second", label: "Second", projectPath: ".second/skills" },
        ],
        invocation: "prompt",
        precedence: {
          scopeOrder: ["global", "project"],
          global: ["first"],
          project: ["second"],
        },
      },
    } as unknown as AgentAdapter;
    const precedenceService = createSkillsServiceForTest({
      adapters: new Map([["precedence", precedenceAdapter]]),
      homeDirectory: () => home,
      env: {},
    });
    await writeSkill(join(home, ".first", "skills", "review"), "review", "Global");
    await writeSkill(join(projectPath, ".second", "skills", "review"), "review", "Project");

    const scan = await precedenceService.scan({ projectLocation, agentKind: "precedence" });
    expect(scan.effectiveSkillIds).toEqual([expect.stringMatching(/^global:first:review:/u)]);
  });

  it("records a per-skill invocation from the provider's frontmatter rule", async () => {
    const ruleAdapter = {
      kind: "rule",
      label: "Rule",
      binary: "rule",
      capabilities: {},
      skillSupport: {
        roots: [{ id: "rule", label: "Rule", projectPath: ".rule/skills" }],
        invocation: "slash",
        invocationForSkill: (frontmatter: Readonly<Record<string, string>>) =>
          frontmatter["model-only"] === "true" ? "prompt" : undefined,
      },
    } as unknown as AgentAdapter;
    const ruleService = createSkillsServiceForTest({
      adapters: new Map([["rule", ruleAdapter]]),
      homeDirectory: () => home,
      env: {},
    });
    await writeSkill(join(projectPath, ".rule", "skills", "plain"), "plain");
    const modelOnlyPath = join(projectPath, ".rule", "skills", "hidden");
    await mkdir(modelOnlyPath, { recursive: true });
    await writeFile(
      join(modelOnlyPath, "SKILL.md"),
      '---\nname: hidden\ndescription: "Hidden"\nmodel-only: true\n---\n',
      "utf8",
    );

    const scan = await ruleService.scan({ projectLocation, agentKind: "rule" });

    expect(scan.invocation).toBe("slash");
    const byName = new Map(scan.skills.map((skill) => [skill.name, skill]));
    expect(byName.get("hidden")?.invocation).toBe("prompt");
    expect(byName.get("plain")).not.toHaveProperty("invocation");
  });

  it("re-applies the provider's per-skill rule to segments at the host boundary", async () => {
    const ruleAdapter = {
      kind: "rule",
      label: "Rule",
      binary: "rule",
      capabilities: {},
      skillSupport: {
        roots: [{ id: "rule", label: "Rule", projectPath: ".rule/skills" }],
        invocation: "slash",
        invocationForSkill: (frontmatter: Readonly<Record<string, string>>) =>
          frontmatter["model-only"] === "true" ? "prompt" : undefined,
      },
    } as unknown as AgentAdapter;
    const ruleService = createSkillsServiceForTest({
      adapters: new Map([["rule", ruleAdapter]]),
      homeDirectory: () => home,
      env: {},
    });
    const plainPath = join(projectPath, ".rule", "skills", "plain");
    await writeSkill(plainPath, "plain");
    const hiddenPath = join(projectPath, ".rule", "skills", "hidden");
    await mkdir(hiddenPath, { recursive: true });
    await writeFile(
      join(hiddenPath, "SKILL.md"),
      '---\nname: hidden\ndescription: "Hidden"\nmodel-only: true\n---\n',
      "utf8",
    );
    const segment = (name: string, path: string): PromptSegment => ({
      kind: "skill",
      name,
      path,
      invocation: `/${name}`,
      provider: "Rule",
      scope: "project",
    });

    // A client that predates the rule sends the provider-wide slash form.
    const segments = await ruleService.filterPluginSkillSegments(
      [
        segment("hidden", join(hiddenPath, "SKILL.md")),
        segment("plain", join(plainPath, "SKILL.md")),
        segment("gone", join(projectPath, ".rule", "skills", "gone", "SKILL.md")),
      ],
      { agentKind: "rule", projectLocation },
    );

    expect(segments.map((item) => (item.kind === "skill" ? item.invocation : undefined))).toEqual([
      "Use the hidden skill.",
      "/plain",
      "/gone",
    ]);
  });

  it("excludes skills disabled by the provider-native catalog", async () => {
    const nativeAdapter = {
      kind: "native",
      label: "Native",
      binary: "native",
      capabilities: { disabledSkillNames: ["testing"] },
      skillSupport: {
        roots: [{ id: "native", label: "Native", projectPath: ".native/skills" }],
        invocation: "prompt",
      },
    } as unknown as AgentAdapter;
    const nativeService = createSkillsServiceForTest({
      adapters: new Map([["native", nativeAdapter]]),
      homeDirectory: () => home,
      env: {},
    });
    await writeSkill(join(projectPath, ".agents", "skills", "testing"), "testing");

    const scan = await nativeService.scan({ projectLocation, agentKind: "native" });

    expect(scan.effectiveSkillIds).toEqual([]);
  });

  it("prepares projections only for the provider being launched", async () => {
    const makeAdapter = (kind: string, path: string) =>
      ({
        kind,
        label: kind,
        binary: kind,
        capabilities: {},
        skillSupport: {
          roots: [{ id: kind, label: kind, projectPath: path }],
          projectionRoots: [{ id: kind, label: kind, projectPath: path }],
          invocation: "prompt",
        },
      }) as unknown as AgentAdapter;
    const selectedService = createSkillsServiceForTest({
      adapters: new Map([
        ["one", makeAdapter("one", ".one/skills")],
        ["two", makeAdapter("two", ".two/skills")],
      ]),
      homeDirectory: () => home,
    });
    await writeSkill(join(projectPath, ".agents", "skills", "testing"), "testing");

    await selectedService.prepareForLaunch(projectLocation, "one");

    expect(
      await readFile(join(projectPath, ".one", "skills", "testing", "SKILL.md"), "utf8"),
    ).toContain("testing");
    await expect(
      readFile(join(projectPath, ".two", "skills", "testing", "SKILL.md"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("projects managed skills and removes the owned projection when disabled", async () => {
    const managed = join(projectPath, ".agents", "skills", "testing");
    await writeSkill(managed, "testing");
    await service.prepareForLaunch(projectLocation);

    const projection = join(projectPath, ".claude", "skills", "testing");
    expect(await readFile(join(projection, "SKILL.md"), "utf8")).toContain("testing");
    expect(
      JSON.parse(await readFile(join(projection, ".poracode-skill.json"), "utf8")),
    ).toMatchObject({ mode: "projection", sourcePath: managed });

    await service.setEnabled({ absolutePath: managed, enabled: false, projectLocation });
    await expect(readFile(join(projection, "SKILL.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    const scan = await service.scan({ projectLocation });
    expect(
      scan.skills.find((skill) => skill.name === "testing" && skill.origin === "managed"),
    ).toMatchObject({ enabled: false });
  });

  it("preserves an existing skill link when copy mode is selected", async () => {
    const managed = join(projectPath, ".agents", "skills", "testing");
    const projection = join(projectPath, ".claude", "skills", "testing");
    await writeSkill(managed, "testing");
    await mkdir(dirname(projection), { recursive: true });
    await symlink(managed, projection, "dir");

    await service.prepareForLaunch(projectLocation, "claude");

    expect((await lstat(projection)).isSymbolicLink()).toBe(true);
    expect(await realpath(projection)).toBe(await realpath(managed));
  });

  it("upgrades copied projections to links when the provider version supports them", async () => {
    let providerVersion = "2.1.202";
    const linkedClaude = {
      kind: "claude",
      label: "Claude Code",
      binary: "claude",
      capabilities: {},
      skillSupport: {
        roots: [
          {
            id: "claude",
            label: "Claude Code",
            projectPath: ".claude/skills",
          },
        ],
        projectionRoots: [
          {
            id: "claude",
            label: "Claude Code",
            projectPath: ".claude/skills",
            linkProjectionFromVersion: "2.1.203",
          },
        ],
        invocation: "slash",
      },
    } as unknown as AgentAdapter;
    const linkedService = createSkillsServiceForTest({
      adapters: new Map([["claude", linkedClaude]]),
      homeDirectory: () => home,
      resolveAgentVersion: () => providerVersion,
    });
    const managed = join(projectPath, ".agents", "skills", "testing");
    const projection = join(projectPath, ".claude", "skills", "testing");
    await writeSkill(managed, "testing");

    await linkedService.prepareForLaunch(projectLocation, "claude");
    expect((await lstat(projection)).isSymbolicLink()).toBe(false);
    expect(
      JSON.parse(await readFile(join(projection, ".poracode-skill.json"), "utf8")),
    ).toMatchObject({ mode: "projection", sourcePath: managed });

    providerVersion = "2.1.203";
    await linkedService.prepareForLaunch(projectLocation, "claude");

    expect((await lstat(projection)).isSymbolicLink()).toBe(true);
    expect(await realpath(projection)).toBe(await realpath(managed));
    const scan = await linkedService.scan({ projectLocation, agentKind: "claude" });
    expect(scan.skills.filter((skill) => skill.name === "testing")).toHaveLength(1);
    expect(scan.skills.find((skill) => skill.name === "testing")).toMatchObject({
      providerId: "agents",
      origin: "managed",
    });
  });

  it("removes retired Poracode projections without deleting provider-owned skills", async () => {
    const grok = {
      kind: "grok",
      label: "Grok",
      binary: "grok",
      capabilities: {},
      skillSupport: {
        roots: [
          {
            id: "grok",
            label: "Grok",
            projectPath: ".grok/skills",
          },
          {
            id: "agents",
            label: "Shared agent skills",
            projectPath: ".agents/skills",
          },
        ],
        invocation: "slash",
      },
    } as unknown as AgentAdapter;
    const grokService = createSkillsServiceForTest({
      adapters: new Map([["grok", grok]]),
      homeDirectory: () => home,
    });
    const managed = join(projectPath, ".agents", "skills", "testing");
    const retiredProjection = join(projectPath, ".grok", "skills", "testing");
    const providerOwned = join(projectPath, ".grok", "skills", "custom");
    await writeSkill(managed, "testing");
    await writeSkill(retiredProjection, "testing");
    await writeFile(
      join(retiredProjection, ".poracode-skill.json"),
      JSON.stringify({
        version: 1,
        mode: "projection",
        sourcePath: managed,
        sourceHash: "stale",
      }),
      "utf8",
    );
    await writeSkill(providerOwned, "custom");

    await grokService.prepareForLaunch(projectLocation, "grok");

    await expect(lstat(retiredProjection)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(providerOwned, "SKILL.md"), "utf8")).toContain("custom");
  });

  it("keeps an imported provider copy disabled and restores it over a stale projection", async () => {
    const managed = join(projectPath, ".agents", "skills", "testing");
    const provider = join(projectPath, ".claude", "skills", "testing");
    await writeSkill(managed, "testing");
    await writeSkill(provider, "testing");

    await service.setEnabled({ absolutePath: provider, enabled: false, projectLocation });
    const disabled = join(projectPath, ".claude", "skills.poracode-disabled", "testing");
    await expect(readFile(join(provider, "SKILL.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(join(disabled, "SKILL.md"), "utf8")).toContain("testing");

    await writeSkill(provider, "testing");
    await writeFile(
      join(provider, ".poracode-skill.json"),
      JSON.stringify({ version: 1, mode: "projection", sourcePath: managed, sourceHash: "stale" }),
      "utf8",
    );
    await service.setEnabled({ absolutePath: disabled, enabled: true, projectLocation });

    expect(await readFile(join(provider, "SKILL.md"), "utf8")).toContain("testing");
    await expect(readFile(join(disabled, "SKILL.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("disables and restores linked imports with their provider source", async () => {
    const source = join(home, ".claude", "skills", "linked-review");
    await writeSkill(source, "linked-review");
    const [linked] = (
      await service.import({
        skills: [
          {
            sourcePath: source,
            destinationScope: "global",
            mode: "link",
            replace: false,
            projectLocation,
          },
        ],
      })
    ).imported;

    expect((await lstat(linked!)).isSymbolicLink()).toBe(true);
    await service.setEnabled({ absolutePath: source, enabled: false, projectLocation });

    const disabledSource = join(home, ".claude", "skills.poracode-disabled", "linked-review");
    const disabledLink = join(home, ".agents", "skills.poracode-disabled", "linked-review");
    await expect(lstat(linked!)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(disabledLink)).isSymbolicLink()).toBe(true);
    expect(await realpath(disabledLink)).toBe(await realpath(disabledSource));
    expect(
      (await service.scan({ projectLocation })).skills.find(
        (skill) => skill.origin === "managed" && skill.name === "linked-review",
      ),
    ).toMatchObject({ enabled: false, linked: true, sourcePath: disabledSource });

    await service.setEnabled({
      absolutePath: disabledSource,
      enabled: true,
      projectLocation,
    });

    expect((await lstat(linked!)).isSymbolicLink()).toBe(true);
    expect(await realpath(linked!)).toBe(await realpath(source));
    await expect(lstat(disabledLink)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("restores a linked import when disabling its source rolls back", async () => {
    const source = join(home, ".claude", "skills", "linked-review");
    await writeSkill(source, "linked-review");
    const [linked] = (
      await service.import({
        skills: [
          {
            sourcePath: source,
            destinationScope: "global",
            mode: "link",
            replace: false,
            projectLocation,
          },
        ],
      })
    ).imported;
    await mkdir(join(projectPath, ".claude"), { recursive: true });
    await writeFile(join(projectPath, ".claude", "skills"), "blocks project synchronization");

    await expect(
      service.setEnabled({ absolutePath: source, enabled: false, projectLocation }),
    ).rejects.toThrow("EEXIST");

    expect(await readFile(join(source, "SKILL.md"), "utf8")).toContain("linked-review");
    expect((await lstat(linked!)).isSymbolicLink()).toBe(true);
    expect(await realpath(linked!)).toBe(await realpath(source));
    await expect(
      lstat(join(home, ".agents", "skills.poracode-disabled", "linked-review")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rolls back a disable when provider projection synchronization fails", async () => {
    const managed = join(projectPath, ".agents", "skills", "testing");
    await writeSkill(managed, "testing");
    await mkdir(join(projectPath, ".claude"), { recursive: true });
    await writeFile(join(projectPath, ".claude", "skills"), "blocks the projection directory");

    await expect(
      service.setEnabled({ absolutePath: managed, enabled: false, projectLocation }),
    ).rejects.toThrow("EEXIST");

    expect(await readFile(join(managed, "SKILL.md"), "utf8")).toContain("testing");
  });

  it("does not overwrite a conflicting provider-owned skill during projection", async () => {
    const managed = join(projectPath, ".agents", "skills", "review");
    const provider = join(projectPath, ".claude", "skills", "review");
    await writeSkill(managed, "review", "Managed version");
    await writeSkill(provider, "review", "Provider version");

    await service.prepareForLaunch(projectLocation);

    expect(await readFile(join(provider, "SKILL.md"), "utf8")).toContain("Provider version");
    await expect(readFile(join(provider, ".poracode-skill.json"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects mutations outside known skill roots", async () => {
    const outside = join(root, "outside");
    await writeSkill(outside, "outside");
    await expect(service.delete({ absolutePath: outside, projectLocation })).rejects.toThrow(
      "outside the configured provider roots",
    );
  });

  it("rejects importing an already managed skill", async () => {
    const managed = join(home, ".agents", "skills", "review");
    await writeSkill(managed, "review");

    await expect(
      service.import({
        skills: [
          {
            sourcePath: managed,
            destinationScope: "global",
            mode: "copy",
            replace: true,
            projectLocation,
          },
        ],
      }),
    ).rejects.toThrow("Only skills discovered in an external provider folder can be imported");
    expect(await readFile(join(managed, "SKILL.md"), "utf8")).toContain("review");
  });

  it("validates the full batch before importing any selected skill", async () => {
    const first = join(home, ".claude", "skills", "first");
    const tooLarge = join(home, ".claude", "skills", "too-large");
    await writeSkill(first, "first");
    await mkdir(tooLarge, { recursive: true });
    await writeFile(join(tooLarge, "SKILL.md"), "x".repeat(1024 * 1024 + 1), "utf8");

    await expect(
      service.import({
        skills: [
          {
            sourcePath: first,
            destinationScope: "global",
            mode: "copy",
            replace: false,
            projectLocation,
          },
          {
            sourcePath: tooLarge,
            destinationScope: "global",
            mode: "copy",
            replace: false,
            projectLocation,
          },
        ],
      }),
    ).rejects.toThrow("SKILL.md is too large to import");
    await expect(
      readFile(join(home, ".agents", "skills", "first", "SKILL.md")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stages a replacement before removing the existing managed skill", async () => {
    const managed = join(home, ".agents", "skills", "review");
    const external = join(home, ".claude", "skills", "review");
    await writeSkill(managed, "review", "Original managed skill");
    await writeSkill(external, "review", "Replacement skill");

    await service.import({
      skills: [
        {
          sourcePath: external,
          destinationScope: "global",
          mode: "copy",
          replace: true,
          projectLocation,
        },
      ],
    });

    expect(await readFile(join(managed, "SKILL.md"), "utf8")).toContain("Replacement skill");
  });

  it("uses the selected WSL distro home for global discovery and imports", async () => {
    const wslRoot = join(root, "wsl");
    const toWslPath = (_distro: string, linuxPath: string) =>
      join(wslRoot, ...linuxPath.split("/").filter(Boolean));
    const wslService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      resolveWslHome: async () => "/home/alice",
      wslFsPath: toWslPath,
    });
    const wslProject: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/work/project",
      uncPath: projectPath,
    };
    const source = join(toWslPath("Ubuntu", "/home/alice"), ".claude", "skills", "wsl-review");
    await writeSkill(source, "wsl-review");

    const scan = await wslService.scan({ projectLocation: wslProject });
    expect(scan.canLinkToGlobal).toBe(false);
    expect(scan.skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "wsl-review",
          scopeLabel: "Global",
          skillFilePath: "/home/alice/.claude/skills/wsl-review/SKILL.md",
        }),
      ]),
    );

    const result = await wslService.import({
      skills: [
        {
          sourcePath: source,
          destinationScope: "global",
          mode: "copy",
          replace: false,
          projectLocation: wslProject,
        },
      ],
    });
    expect(result.imported).toEqual([
      join(toWslPath("Ubuntu", "/home/alice"), ".agents", "skills", "wsl-review"),
    ]);
  });

  it("resolves WSL skill directory links before reading SKILL.md", async () => {
    const wslRoot = join(root, "wsl-links");
    const toWslPath = (_distro: string, linuxPath: string) =>
      join(wslRoot, ...linuxPath.split("/").filter(Boolean));
    const linkedTarget = join(wslRoot, "linked-target");
    const resolvedTarget = join(toWslPath("Ubuntu", "/home/alice"), ".agents", "skills", "review");
    const providerLink = join(toWslPath("Ubuntu", "/home/alice"), ".claude", "skills", "review");
    await writeSkill(linkedTarget, "review", "Unresolved link");
    await writeSkill(resolvedTarget, "review", "Resolved WSL link");
    await mkdir(join(providerLink, ".."), { recursive: true });
    await symlink(linkedTarget, providerLink, process.platform === "win32" ? "junction" : "dir");

    const wslService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      resolveWslHome: async () => "/home/alice",
      resolveWslRealPaths: async (_distro, paths) =>
        paths.map((p) =>
          p === "/home/alice/.claude/skills/review" ? "/home/alice/.agents/skills/review" : p,
        ),
      resolveWslWindowsPaths: async () => [],
      wslFsPath: toWslPath,
    });
    const scan = await wslService.scan({ wslDistro: "Ubuntu" });
    const skill = scan.skills.find(
      (entry) => entry.providerId === "claude" && entry.folderName === "review",
    );

    expect(skill).toMatchObject({
      description: "Resolved WSL link",
      linked: true,
      sourcePath: resolvedTarget,
      valid: true,
    });
    expect(skill?.invalidReason).toBeUndefined();
  });

  it("resolves a symlinked WSL global root that points to a Windows drive before scanning", async () => {
    const wslRoot = join(root, "wsl-symlinked-root");
    const toWslPath = (_distro: string, linuxPath: string) =>
      join(wslRoot, ...linuxPath.split("/").filter(Boolean));
    const windowsRealRoot = join(root, "mnt-c", "Users", "alice", ".agents", "skills");
    const skillName = "wsl-symlinked-review";
    const linuxRoot = "/home/alice/.agents/skills";
    const mntTarget = "/mnt/c/Users/alice/.agents/skills";
    const importSource = join(
      toWslPath("Ubuntu", "/home/alice"),
      ".claude",
      "skills",
      "import-source",
    );
    await writeSkill(join(windowsRealRoot, skillName), skillName, "Symlinked root resolved");
    await writeSkill(importSource, "import-source");
    const wslService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      resolveWslHome: async () => "/home/alice",
      resolveWslRealPaths: async (_distro, paths) =>
        paths.map((p) => (p === linuxRoot ? mntTarget : p)),
      resolveWslWindowsPaths: async (_distro, paths) =>
        paths.map((p) => (p === mntTarget ? windowsRealRoot : undefined)),
      wslFsPath: toWslPath,
    });
    const scan = await wslService.scan({ wslDistro: "Ubuntu" });
    const skill = scan.skills.find((entry) => entry.folderName === skillName);
    expect(skill).toMatchObject({
      name: skillName,
      description: "Symlinked root resolved",
      scope: "global",
      valid: true,
      rootPath: windowsRealRoot,
      skillFilePath: `${linuxRoot}/${skillName}/SKILL.md`,
    });
    expect(skill?.linked).toBe(false);
    await wslService.setEnabled({
      absolutePath: skill!.absolutePath,
      enabled: false,
      wslDistro: "Ubuntu",
    });
    const disabled = (await wslService.scan({ wslDistro: "Ubuntu" })).skills.find(
      (entry) => entry.folderName === skillName,
    );
    expect(disabled).toMatchObject({ enabled: false });
    const imported = await wslService.import({
      skills: [
        {
          sourcePath: importSource,
          destinationScope: "global",
          mode: "copy",
          replace: false,
          wslDistro: "Ubuntu",
        },
      ],
    });
    expect(imported.imported).toEqual([join(windowsRealRoot, "import-source")]);
  });

  it("maps a direct /mnt skill root to its Windows path", async () => {
    const wslRoot = join(root, "wsl-direct-mnt");
    const windowsHome = join(root, "windows-home");
    const linuxHome = "/mnt/c/Users/alice";
    const linuxSkillsRoot = `${linuxHome}/.claude/skills`;
    const linuxManagedRoot = `${linuxHome}/.agents/skills`;
    const windowsSkillsRoot = join(windowsHome, ".claude", "skills");
    const windowsManagedRoot = join(windowsHome, ".agents", "skills");
    const toWslPath = (_distro: string, linuxPath: string) =>
      join(wslRoot, ...linuxPath.split("/").filter(Boolean));
    await writeSkill(join(windowsSkillsRoot, "direct-mnt-review"), "direct-mnt-review");
    const wslService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      resolveWslHome: async () => linuxHome,
      resolveWslRealPaths: async (_distro, paths) =>
        paths.map((path) => (path === linuxManagedRoot ? undefined : path)),
      resolveWslWindowsPaths: async (_distro, paths) =>
        paths.map((path) =>
          path === linuxSkillsRoot
            ? windowsSkillsRoot
            : path === linuxManagedRoot
              ? windowsManagedRoot
              : undefined,
        ),
      wslFsPath: toWslPath,
    });
    const scan = await wslService.scan({ wslDistro: "Ubuntu", agentKind: "claude" });
    const skill = scan.skills.find((entry) => entry.folderName === "direct-mnt-review");
    expect(skill).toMatchObject({ rootPath: windowsSkillsRoot, valid: true });
    expect(scan.effectiveSkillIds).toContain(skill!.id);
    const imported = await wslService.import({
      skills: [
        {
          sourcePath: skill!.absolutePath,
          destinationScope: "global",
          mode: "copy",
          replace: false,
          wslDistro: "Ubuntu",
        },
      ],
    });
    expect(imported.imported).toEqual([join(windowsManagedRoot, "direct-mnt-review")]);
  });

  it("manages a WSL user's global skills without requiring a project", async () => {
    const wslRoot = join(root, "wsl-global");
    const toWslPath = (_distro: string, linuxPath: string) =>
      join(wslRoot, ...linuxPath.split("/").filter(Boolean));
    const wslService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      resolveWslHome: async () => "/home/alice",
      wslFsPath: toWslPath,
    });
    const managed = join(
      toWslPath("Ubuntu", "/home/alice"),
      ".agents",
      "skills",
      "wsl-global-review",
    );
    await writeSkill(managed, "wsl-global-review");

    const scan = await wslService.scan({ wslDistro: "Ubuntu" });

    expect(scan.skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "wsl-global-review",
          scope: "global",
          scopeLabel: "Global",
        }),
      ]),
    );
    await wslService.setEnabled({ absolutePath: managed, enabled: false, wslDistro: "Ubuntu" });
    const disabled = (await wslService.scan({ wslDistro: "Ubuntu" })).skills.find(
      (skill) => skill.name === "wsl-global-review",
    );
    expect(disabled).toMatchObject({ enabled: false });
    await wslService.setEnabled({
      absolutePath: disabled!.absolutePath,
      enabled: true,
      wslDistro: "Ubuntu",
    });
    expect(
      (await wslService.scan({ wslDistro: "Ubuntu" })).skills.find(
        (skill) => skill.name === "wsl-global-review",
      ),
    ).toMatchObject({ enabled: true });
  });

  it("installs a validated marketplace skill and projects it for Claude", async () => {
    const marketplaceHtml =
      '<script>{\\"source\\":\\"example/skills\\",\\"skillId\\":\\"unique-managed-skill\\",\\"name\\":\\"unique-managed-skill\\",\\"installs\\":42,\\"weeklyInstalls\\":[1,2,3],\\"isOfficial\\":true}</script>';
    const marketplaceService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      fetch: (async (input) => {
        const url = String(input);
        if (url === "https://www.skills.sh/") return new Response(marketplaceHtml);
        if (url === "https://api.github.com/repos/example/skills") {
          return Response.json({ default_branch: "main" });
        }
        if (url.includes("/git/trees/main?recursive=1")) {
          return Response.json({
            truncated: false,
            tree: [
              {
                path: "skills/unique-managed-skill/SKILL.md",
                type: "blob",
                mode: "100644",
                size: 96,
              },
            ],
          });
        }
        if (url.includes("raw.githubusercontent.com")) {
          return new Response(
            "---\nname: unique-managed-skill\ndescription: Unique managed test skill\n---\n",
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    await marketplaceService.listMarketplace({ marketplace: "skills-sh", sort: "rank" });
    const result = await marketplaceService.installMarketplace({
      marketplace: "skills-sh",
      marketplaceSkillId: "example/skills/unique-managed-skill",
      destinationScope: "global",
      replace: false,
    });

    expect(result.installed).toBe(join(home, ".agents", "skills", "unique-managed-skill"));
    expect(
      await readFile(join(home, ".claude", "skills", "unique-managed-skill", "SKILL.md"), "utf8"),
    ).toContain("Unique managed test skill");

    const privateResult = await marketplaceService.installMarketplace({
      marketplace: "skills-sh",
      marketplaceSkillId: "example/skills/unique-managed-skill",
      destinationScope: "global",
      availability: "poracode",
      replace: false,
    });
    expect(privateResult.installed).toBe(join(home, ".poracode", "skills", "unique-managed-skill"));
  });

  it("lists Skills Directory through its public registry", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({
        registry: "skillsdirectory",
        skills: [
          {
            name: "Secure review",
            slug: "example-secure-review",
            description: "Review code securely",
            repository: "example/skills",
            stars: 120,
            verified: true,
          },
        ],
        pagination: { total: 96_920, limit: 100, offset: 0, hasMore: true },
      }),
    );
    const marketplaceService = createSkillsServiceForTest({
      adapters,
      homeDirectory: () => home,
      fetch: fetchMock,
    });

    await expect(
      marketplaceService.listMarketplace({
        marketplace: "skills-directory",
        query: "review",
        sort: "rank",
      }),
    ).resolves.toMatchObject({
      marketplace: "skills-directory",
      total: 96_920,
      skills: [
        {
          id: "example-secure-review",
          source: "example/skills",
          skillId: "secure-review",
          stars: 120,
        },
      ],
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://www.skillsdirectory.com/api/registry?q=review&limit=100&sort=stars",
    );
  });

  it("resolves profile-specific global skill roots inside the selected WSL distro", async () => {
    const profileAdapter = {
      kind: "claude:work",
      label: "Claude Work",
      binary: "claude",
      capabilities: {},
      skillSupport: {
        roots: [
          {
            id: "claude",
            label: "Claude Work",
            globalPath: ".claude/skills",
            globalBasePath: "~/.profiles/work",
            globalOverride: { env: "CLAUDE_CONFIG_DIR", path: "skills" },
          },
        ],
        invocation: "slash",
      },
    } as unknown as AgentAdapter;
    const wslRoot = join(root, "profile-wsl");
    const toWslPath = (_distro: string, linuxPath: string) =>
      join(wslRoot, ...linuxPath.split("/").filter(Boolean));
    const profileService = createSkillsServiceForTest({
      adapters: new Map([["claude:work", profileAdapter]]),
      homeDirectory: () => home,
      env: {},
      resolveWslHome: async () => "/home/alice",
      wslFsPath: toWslPath,
    });
    await writeSkill(
      join(toWslPath("Ubuntu", "/home/alice/.profiles/work"), "skills", "profile-review"),
      "profile-review",
    );

    const scan = await profileService.scan({
      projectLocation: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/work/project",
        uncPath: projectPath,
      },
      agentKind: "claude:work",
    });

    expect(scan.effectiveSkillIds).toEqual([
      expect.stringMatching(/^global:claude:profile-review:/u),
    ]);
    expect(scan.skills.find((skill) => skill.name === "profile-review")?.skillFilePath).toBe(
      "/home/alice/.profiles/work/skills/profile-review/SKILL.md",
    );
  });

  it("resolves provider home overrides from the selected WSL environment", async () => {
    const overrideAdapter = {
      kind: "override",
      label: "Override",
      binary: "override",
      capabilities: {},
      skillSupport: {
        roots: [
          {
            id: "override",
            label: "Override",
            globalPath: ".override/skills",
            globalOverride: { env: "OVERRIDE_HOME", path: "skills" },
          },
        ],
        invocation: "prompt",
      },
    } as unknown as AgentAdapter;
    const wslRoot = join(root, "override-wsl");
    const toWslPath = (_distro: string, linuxPath: string) =>
      join(wslRoot, ...linuxPath.split("/").filter(Boolean));
    const overrideService = createSkillsServiceForTest({
      adapters: new Map([["override", overrideAdapter]]),
      homeDirectory: () => home,
      resolveWslHome: async () => "/home/alice",
      resolveWslEnv: async () => ({ OVERRIDE_HOME: "/srv/override" }),
      wslFsPath: toWslPath,
    });
    await writeSkill(
      join(toWslPath("Ubuntu", "/srv/override"), "skills", "override-review"),
      "override-review",
    );

    const scan = await overrideService.scan({
      projectLocation: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/work/project",
        uncPath: projectPath,
      },
      agentKind: "override",
    });

    expect(scan.skills.find((skill) => skill.name === "override-review")?.skillFilePath).toBe(
      "/srv/override/skills/override-review/SKILL.md",
    );
  });
});
