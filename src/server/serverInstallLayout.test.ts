import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_PLUGINS_DIR_ENV,
  BUNDLED_PLUGINS_DIR_ENV,
  BUNDLED_SKILLS_DIR_ENV,
  COMPUTER_USE_HELPER_ROOT_ENV,
  ServerLayoutError,
  WSL_HELPERS_DIR_ENV,
  resolveOptionalServerInstallLayout,
  resolveServerInstallLayout,
  resolveServerResourceDirs,
} from "./serverInstallLayout";

const fixtureRoots: string[] = [];

function makeTempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  fixtureRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makePrefixShape(options: {
  withSkills?: boolean;
  withPlugins?: boolean;
  withWslHelpers?: boolean;
}): { root: string; libDir: string } {
  const root = makeTempRoot("poracode-prefix-");
  const libDir = join(root, "lib");
  mkdirSync(libDir, { recursive: true });
  mkdirSync(join(root, "resources"), { recursive: true });
  if (options.withWslHelpers !== false) mkdirSync(join(root, "resources", "wsl-helpers"));
  if (options.withSkills) mkdirSync(join(root, "resources", "skills"));
  if (options.withPlugins) mkdirSync(join(root, "resources", "plugins"));
  writeFileSync(join(root, "package.json"), "{}\n", "utf8");
  return { root, libDir };
}

function makeCheckoutShape(): { root: string; libDir: string } {
  const root = makeTempRoot("poracode-checkout-");
  const libDir = join(root, "dist", "main");
  mkdirSync(libDir, { recursive: true });
  mkdirSync(join(root, "resources"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}\n", "utf8");
  return { root, libDir };
}

describe("resolveServerInstallLayout", () => {
  it.skipIf(process.platform !== "win32")(
    "resolves namespaced Windows bundle paths to one physical layout",
    () => {
      for (const { root, libDir } of [makePrefixShape({}), makeCheckoutShape()]) {
        const layout = resolveServerInstallLayout({ libDir: toNamespacedPath(libDir) });
        expect(layout.root).toBe(realpathSync.native(root));
        expect(layout.libDir).toBe(realpathSync.native(libDir));
        expect(layout.resourcesDir).toBe(join(realpathSync.native(root), "resources"));
      }
    },
  );

  it("resolves the documented install prefix shape", () => {
    const { root, libDir } = makePrefixShape({});
    const layout = resolveServerInstallLayout({ libDir });
    expect(layout).toMatchObject({
      layoutVersion: 1,
      kind: "prefix",
      root,
      libDir,
      resourcesDir: join(root, "resources"),
    });
  });

  it("resolves the repository checkout shape", () => {
    const { root, libDir } = makeCheckoutShape();
    const layout = resolveServerInstallLayout({ libDir });
    expect(layout).toMatchObject({ layoutVersion: 1, kind: "checkout", root });
  });

  it("refuses a bundle relocated outside any supported shape", () => {
    const stray = makeTempRoot("poracode-stray-");
    expect(() => resolveServerInstallLayout({ libDir: stray })).toThrow(ServerLayoutError);
    expect(() => resolveServerInstallLayout({ libDir: stray })).toThrow(/Supported layouts/u);
  });

  it("refuses a prefix without its resources directory", () => {
    const root = makeTempRoot("poracode-prefix-");
    const libDir = join(root, "lib");
    mkdirSync(libDir, { recursive: true });
    writeFileSync(join(root, "package.json"), "{}\n", "utf8");
    expect(() => resolveServerInstallLayout({ libDir })).toThrow(ServerLayoutError);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a resources directory reached through a symlink",
    () => {
      const root = makeTempRoot("poracode-prefix-");
      const libDir = join(root, "lib");
      mkdirSync(libDir, { recursive: true });
      mkdirSync(join(root, "actual-resources", "wsl-helpers"), { recursive: true });
      symlinkSync(join(root, "actual-resources"), join(root, "resources"));
      writeFileSync(join(root, "package.json"), "{}\n", "utf8");
      expect(() => resolveServerInstallLayout({ libDir })).toThrow(ServerLayoutError);
      expect(() => resolveServerInstallLayout({ libDir })).toThrow(/Supported layouts/u);
    },
  );

  it("offers a non-throwing variant for informational callers", () => {
    const stray = makeTempRoot("poracode-stray-");
    expect(resolveOptionalServerInstallLayout({ libDir: stray })).toBeUndefined();
    const { libDir } = makePrefixShape({});
    expect(resolveOptionalServerInstallLayout({ libDir })?.kind).toBe("prefix");
  });
});

describe("resolveServerResourceDirs", () => {
  it("resolves required and optional assets from the prefix layout", () => {
    const { libDir } = makePrefixShape({ withSkills: true, withPlugins: true });
    const dirs = resolveServerResourceDirs({ layout: resolveServerInstallLayout({ libDir }) });
    expect(dirs.wslHelpersDir).toBe(join(libDir, "..", "resources", "wsl-helpers"));
    expect(dirs.bundledSkillsDir).toBe(join(libDir, "..", "resources", "skills"));
    expect(dirs.bundledPluginsDir).toBe(join(libDir, "..", "resources", "plugins"));
    expect(dirs.agentPluginsDir).toBeUndefined();
    expect(dirs.computerUseHelperRoot).toBeUndefined();
  });

  it("resolves staged SSH and computer-use dirs from the prefix layout", () => {
    const { libDir } = makePrefixShape({ withSkills: true, withPlugins: true });
    mkdirSync(join(libDir, "..", "resources", "agent-plugins"));
    mkdirSync(join(libDir, "..", "resources", "computer-use-helper"));
    const dirs = resolveServerResourceDirs({ layout: resolveServerInstallLayout({ libDir }) });
    expect(dirs.agentPluginsDir).toBe(join(libDir, "..", "resources", "agent-plugins"));
    expect(dirs.computerUseHelperRoot).toBe(join(libDir, "..", "resources", "computer-use-helper"));
  });

  it("reports optional assets as absent when the layout omits them", () => {
    const { libDir } = makePrefixShape({});
    const dirs = resolveServerResourceDirs({ layout: resolveServerInstallLayout({ libDir }) });
    expect(dirs.wslHelpersDir).toBe(join(libDir, "..", "resources", "wsl-helpers"));
    expect(dirs.bundledSkillsDir).toBeUndefined();
    expect(dirs.bundledPluginsDir).toBeUndefined();
  });

  it("fails loudly when the required asset is missing from a resolved layout", () => {
    const root = makeTempRoot("poracode-prefix-");
    const libDir = join(root, "lib");
    mkdirSync(libDir, { recursive: true });
    mkdirSync(join(root, "resources"), { recursive: true });
    writeFileSync(join(root, "package.json"), "{}\n", "utf8");
    expect(() =>
      resolveServerResourceDirs({ layout: resolveServerInstallLayout({ libDir }) }),
    ).toThrow(/wsl-helpers/u);
  });

  it("ignores an inherited experimental helper root before resolving the Rust fallback", () => {
    const { libDir } = makePrefixShape({});
    const layout = resolveServerInstallLayout({ libDir });
    const fallback = join(layout.resourcesDir, "computer-use-helper");
    mkdirSync(fallback);
    expect(
      resolveServerResourceDirs({
        layout,
        env: {
          [COMPUTER_USE_HELPER_ROOT_ENV]: join(
            layout.resourcesDir,
            "blood-helpers",
            "computer-use-helper",
          ),
        },
      }).computerUseHelperRoot,
    ).toBe(fallback);
  });

  it("honors explicit declarations over the layout", () => {
    const { libDir } = makePrefixShape({});
    const declared = makeTempRoot("poracode-declared-");
    const dirs = resolveServerResourceDirs({
      env: {
        [WSL_HELPERS_DIR_ENV]: declared,
        [BUNDLED_SKILLS_DIR_ENV]: declared,
        [BUNDLED_PLUGINS_DIR_ENV]: declared,
        [AGENT_PLUGINS_DIR_ENV]: declared,
        [COMPUTER_USE_HELPER_ROOT_ENV]: declared,
      },
      layout: resolveServerInstallLayout({ libDir }),
    });
    expect(dirs).toEqual({
      wslHelpersDir: declared,
      bundledSkillsDir: declared,
      bundledPluginsDir: declared,
      agentPluginsDir: declared,
      computerUseHelperRoot: declared,
    });
  });

  it("falls back to the layout for assets without a declaration", () => {
    const { libDir } = makePrefixShape({ withSkills: true, withPlugins: true });
    mkdirSync(join(libDir, "..", "resources", "agent-plugins"));
    mkdirSync(join(libDir, "..", "resources", "computer-use-helper"));
    const wslDeclared = makeTempRoot("poracode-declared-");
    const pluginsDeclared = makeTempRoot("poracode-declared-");
    const dirs = resolveServerResourceDirs({
      env: {
        [WSL_HELPERS_DIR_ENV]: wslDeclared,
        [BUNDLED_PLUGINS_DIR_ENV]: pluginsDeclared,
      },
      layout: resolveServerInstallLayout({ libDir }),
    });
    expect(dirs).toEqual({
      wslHelpersDir: wslDeclared,
      bundledSkillsDir: join(libDir, "..", "resources", "skills"),
      bundledPluginsDir: pluginsDeclared,
      agentPluginsDir: join(libDir, "..", "resources", "agent-plugins"),
      computerUseHelperRoot: join(libDir, "..", "resources", "computer-use-helper"),
    });
  });

  it("rejects a declared directory that does not exist", () => {
    const declared = makeTempRoot("poracode-declared-");
    expect(() =>
      resolveServerResourceDirs({
        env: { [WSL_HELPERS_DIR_ENV]: join(declared, "missing") },
      }),
    ).toThrow(/points at a directory that does not exist/u);
  });

  it("rejects a required missing asset when no layout and no declaration exist", () => {
    expect(() => resolveServerResourceDirs({ env: {} })).toThrow(
      /wsl-helpers assets are required/u,
    );
  });

  it("never resolves a relative declared directory", () => {
    expect(() =>
      resolveServerResourceDirs({ env: { [WSL_HELPERS_DIR_ENV]: "resources/wsl-helpers" } }),
    ).toThrow(/must be an absolute path/u);
  });
});
