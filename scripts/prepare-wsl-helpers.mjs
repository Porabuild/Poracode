/**
 * Stages the remaining JavaScript helpers run inside WSL into
 * `resources/wsl-helpers/` so electron-builder can bundle them as
 * extraResources:
 *
 *   1. `cursor-sdk-worker.mjs` — isolated transport shell that dynamically
 *      imports a Cursor SDK installed inside the target distro.
 *   2. `commandcode-mcp-mod.mjs` — session-local MCP tool integration.
 *   3. `pi-mcp-extension.mjs` — terminal and RPC MCP tool integration.
 *
 * The MCP proxy/relay/filter/stdio launch helpers and the MCP probe are
 * the native `poracode-mcp-relay` binary (`--probe` mode) staged separately
 * by `scripts/prepare-mcp-relay.mjs`; there are no JavaScript workers.
 *
 * The WSL bridge and filesystem watcher are native `poracode-wslexec`
 * modes and are staged by `prepare-wslexec.mjs`. Remove old generated copies
 * so packaging cannot accidentally ship retired Node helpers. Live JavaScript
 * helpers are compared byte-for-byte before copy.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..");
const destDir = join(repoRoot, "resources", "wsl-helpers");

mkdirSync(destDir, { recursive: true });

rmSync(join(destDir, "bridge.mjs"), { force: true });
rmSync(join(destDir, "watcher.node"), { force: true });
stageCursorSdkWorker();
stageCommandCodeMcpMod();
stagePiMcpExtension();

function stageCursorSdkWorker() {
  const src = join(repoRoot, "dist", "main", "cursorSdkWorker.mjs");
  if (!existsSync(src)) {
    throw new Error(`Cursor SDK worker missing; run build:electron first: ${src}`);
  }
  assertSelfContainedWorker(src, "Cursor SDK worker");
  const dest = join(destDir, "cursor-sdk-worker.mjs");
  copyIfChanged(src, dest, "cursorSdkWorker.mjs");
}

function copyIfChanged(src, dest, label) {
  if (existsSync(dest) && readFileSync(src).equals(readFileSync(dest))) {
    console.log(`[prepare-wsl-helpers] ${label} already current, skipping`);
    return;
  }
  copyFileSync(src, dest);
  console.log(`[prepare-wsl-helpers] ${label} -> ${dest}`);
}

function assertSelfContainedWorker(path, label = "Worker") {
  const source = readFileSync(path, "utf8");
  const imports = source.matchAll(/^import(?:[\s\S]*?\sfrom\s*)?["']([^"']+)["'];?$/gm);
  const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
  const external = [...imports].map((match) => match[1]).filter((name) => !builtins.has(name));
  if (external.length > 0) {
    throw new Error(`${label} is not self-contained: ${[...new Set(external)].join(", ")}`);
  }
}

function stageCommandCodeMcpMod() {
  const src = join(repoRoot, "dist", "main", "commandCodeMcpMod.mjs");
  assertSelfContainedWorker(src, "Command Code MCP mod");
  copyIfChanged(src, join(destDir, "commandcode-mcp-mod.mjs"), "commandCodeMcpMod.mjs");
}

function stagePiMcpExtension() {
  const src = join(repoRoot, "dist", "main", "piMcpExtension.mjs");
  assertSelfContainedWorker(src, "Pi MCP extension");
  copyIfChanged(src, join(destDir, "pi-mcp-extension.mjs"), "piMcpExtension.mjs");
}
