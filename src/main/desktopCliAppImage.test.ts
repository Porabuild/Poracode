import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { selectedDesktopAppImage } from "@/shared/desktopAppImage";
import { appImageCliLauncher } from "./desktopCliAppImage";

const { createLinuxAppRun } = createRequire(import.meta.url)("../../build/linux-cli.cjs") as {
  createLinuxAppRun(executableName: string, program: string): string;
};
const word = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/** Frozen: the command that releases before the native program registered. */
function v1Launcher(image: string): string {
  const bootstrap = [
    'const {join} = require("node:path");',
    'const {pathToFileURL} = require("node:url");',
    'if (!process.env.APPDIR) throw new Error("Poracode AppImage did not mount its runtime.");',
    'process.argv[1] = join(process.env.APPDIR, "resources/desktop-cli/bootstrap.mjs");',
    "import(pathToFileURL(process.argv[1]).href)",
    ".catch(error => { console.error(error); process.exitCode = 1; });",
  ].join("\n");
  return `#!/bin/sh
# poracode-appimage-cli-v1
exec env NODE_OPTIONS= NODE_PATH= ELECTRON_RUN_AS_NODE=1 APPDIR= ${[image, "-e", bootstrap, "--", "poracode"].map(word).join(" ")} "$@"
`;
}

describe.skipIf(process.platform === "win32")("durable AppImage CLI launcher", () => {
  let root: string;
  beforeEach(() => {
    mkdirSync(resolve("tmp"), { recursive: true });
    root = mkdtempSync(resolve("tmp/appimage shell's fixture-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("ignores an AppImage terminal's inherited identity when this app is installed separately", () => {
    const mount = join(root, "terminal mount");
    const installed = join(root, "installed Poracode");
    for (const directory of [mount, installed]) {
      mkdirSync(join(directory, "resources"), { recursive: true });
      writeFileSync(join(directory, "poracode-desktop"), "selected executable");
    }
    const image = join(root, "Poracode.AppImage");
    writeFileSync(image, "image");
    const input = {
      platform: "linux" as const,
      resourcesDir: join(installed, "resources"),
      executablePath: join(installed, "poracode-desktop"),
      env: { APPIMAGE: image, APPDIR: mount },
    };
    expect(selectedDesktopAppImage(input)).toBeUndefined();
    expect(
      selectedDesktopAppImage({
        ...input,
        resourcesDir: join(mount, "resources"),
        executablePath: join(mount, "poracode-desktop"),
      }),
    ).toBe(image);
  });

  // A native AppImage mounts itself, names the mount in APPDIR and starts its
  // AppRun. Model that boundary without FUSE.
  function writeImage(image: string, mount: string) {
    const appDir = join(root, mount);
    const programDir = join(appDir, "resources", "cli", "linux-x64");
    mkdirSync(programDir, { recursive: true });
    writeFileSync(
      join(programDir, "poracode-cli"),
      [
        "#!/bin/sh",
        'printf "program=%s\\n" "$0"',
        'for argument in "$@"; do printf "<%s>\\n" "$argument"; done',
        'printf "switch=%s node=%s helpers=%s skills=%s\\n" "${PORACODE_APPIMAGE_CLI-unset}" "${ELECTRON_RUN_AS_NODE-unset}" "${PORACODE_WSL_HELPERS_DIR-unset}" "${PORACODE_BUNDLED_SKILLS_DIR-unset}"',
        "exit 7",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(join(appDir, "unshare"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(join(appDir, "poracode-desktop"), '#!/bin/sh\necho "gui $*"\n', { mode: 0o755 });
    const appRun = join(appDir, "AppRun");
    writeFileSync(appRun, createLinuxAppRun("poracode-desktop", "cli/linux-x64/poracode-cli"), {
      mode: 0o755,
    });
    writeFileSync(image, `#!/bin/sh\nexport APPDIR=${word(appDir)}\nexec ${word(appRun)} "$@"\n`, {
      mode: 0o755,
    });
    return join(programDir, "poracode-cli");
  }

  const args = ["-p", "two words", "", `"quoted" 'text'`, "$(echo unsafe)", "--", "tail"];
  const given = args.map((argument) => `<${argument}>\n`).join("");

  it("starts the native program of each fresh mount and forwards arguments and its exit code", () => {
    const image = join(root, "Poracode's $(echo unsafe).AppImage");
    const launcher = join(root, "poracode-next");
    writeFileSync(launcher, appImageCliLauncher(image), { mode: 0o755 });
    for (const mount of ["first mount", "updated mount"]) {
      const program = writeImage(image, mount);
      const result = spawnSync(launcher, args, {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          APPDIR: root,
          PORACODE_WSL_HELPERS_DIR: join(root, "resources", "wsl-helpers"),
          PORACODE_BUNDLED_SKILLS_DIR: "/explicit/custom-skills",
        },
      });
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(
        `program=${program}\n${given}switch=unset node=unset helpers=unset skills=/explicit/custom-skills\n`,
      );
      expect(result.status).toBe(7);
    }
  });

  it("keeps the v1 command of an older release working in an updated image", () => {
    const image = join(root, "Poracode's release.AppImage");
    const program = writeImage(image, "updated mount");
    const launcher = join(root, "poracode");
    writeFileSync(launcher, v1Launcher(image), { mode: 0o755 });
    const result = spawnSync(launcher, args, {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
    });
    expect(result.stdout).toBe(
      `program=${program}\n${given}switch=unset node=unset helpers=unset skills=unset\n`,
    );
    expect(result.status).toBe(7);
  });

  it("still opens the desktop app without the switch", () => {
    const image = join(root, "Poracode.AppImage");
    writeImage(image, "mount");
    expect(
      execFileSync(image, ["gui-arg"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } }),
    ).toBe("gui --no-sandbox gui-arg\n");
  });
});
