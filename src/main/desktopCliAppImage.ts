import { DESKTOP_CLI_RESOURCE_DIRECTORIES } from "../../packages/poracode-cli/lib/desktopBundle.mjs";

/**
 * The command that an AppImage registers. It enters the durable image again, and
 * AppRun (build/linux-cli.cjs) starts the native program of the fresh mount.
 */
export function appImageCliLauncher(imagePath: string): string {
  const image = `'${imagePath.replaceAll("'", `'"'"'`)}'`;
  return [
    "#!/bin/sh",
    "# poracode-appimage-cli-v2",
    // A terminal inside an AppImage names the folders of a mount that can be gone.
    'if [ -n "${APPDIR-}" ]; then',
    '  if [ -d "$APPDIR" ]; then APPDIR=$(CDPATH= cd -P "$APPDIR" && pwd) || exit 1; fi',
    ...Object.entries(DESKTOP_CLI_RESOURCE_DIRECTORIES).map(
      ([key, directory]) =>
        `  if [ "\${${key}-}" = "$APPDIR/resources/${directory}" ]; then unset ${key}; fi`,
    ),
    "fi",
    "unset APPDIR",
    `exec env PORACODE_APPIMAGE_CLI=1 ${image} "$@"`,
    "",
  ].join("\n");
}
