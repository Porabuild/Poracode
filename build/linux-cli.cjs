const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const {
  generateAppRunScript,
  validateCriticalPathString,
} = require("app-builder-lib/out/targets/appimage/appImageUtil");

function createLinuxAppRun(executableName, program) {
  validateCriticalPathString(executableName, "executableName");
  if (!/^cli\/linux-(?:x64|arm64)\/poracode-cli$/u.test(program))
    throw new Error(`Unexpected AppImage command program: ${program}`);
  const script = generateAppRunScript({
    ExecutableName: executableName,
    DesktopFileName: `${executableName}.desktop`,
    ProductFilename: executableName,
    ProductName: executableName,
    ResourceName: `appimagekit-${executableName}`,
  });
  const marker = '\nif [ -z "$APPIMAGE_EXIT_AFTER_INSTALL" ] ; then';
  if (script.split(marker).length !== 2)
    throw new Error("The AppImage launcher changed; review CLI entry placement before packaging.");
  // Enter the command before AppRun adds GUI flags or installs its GUI exit
  // trap; retain upstream GUI behavior verbatim. The second branch serves a
  // command that an older release registered (`-e <bootstrap> -- poracode ...`),
  // until the desktop app starts once and replaces it.
  const entry = [
    "",
    "# poracode-appimage-cli-entry-v2",
    'if [ "$PORACODE_APPIMAGE_CLI" = 1 ]; then',
    "  unset PORACODE_APPIMAGE_CLI",
    `  exec "$APPDIR/resources/${program}" "$@"`,
    "fi",
    'if [ "$ELECTRON_RUN_AS_NODE" = 1 ] && [ "$1" = -e ] && [ "$3" = -- ] && [ "$4" = poracode ]; then',
    "  unset ELECTRON_RUN_AS_NODE NODE_OPTIONS NODE_PATH",
    "  shift 4",
    `  exec "$APPDIR/resources/${program}" "$@"`,
    "fi",
    "",
  ].join("\n");
  return script.replace(marker, () => entry + marker);
}

function writeLinuxAppRun(resourcesDir, appOutDir) {
  const manifest = JSON.parse(
    readFileSync(join(resourcesDir, "desktop-cli", "manifest.json"), "utf8"),
  );
  // Both AppImage builders copy appOutDir over their generated AppRun afterward.
  writeFileSync(
    join(appOutDir, "AppRun"),
    createLinuxAppRun(manifest.executableName, manifest.program),
    {
      mode: 0o755,
    },
  );
}

module.exports = { createLinuxAppRun, writeLinuxAppRun };
