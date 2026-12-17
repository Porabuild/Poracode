import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildSshRuntimeArchive } from "./build-ssh-runtime-archive.mjs";

const root = process.cwd();
const archiveOutDir = resolve(root, ".tmp/web-ssh-runtime-bundles");
const bundle = buildSshRuntimeArchive({
  mainBundleDir: resolve(root, "dist/main"),
  agentPluginsDir: resolve(root, "resources/agent-plugins"),
  wslHelpersDir: resolve(root, "resources/wsl-helpers"),
  hostdDir: resolve(root, "resources/hostd"),
  skillsDir: resolve(root, "resources/skills"),
  pluginsDir: resolve(root, "resources/plugins"),
  outDir: archiveOutDir,
});
const outDir = resolve(root, "resources/web-ssh-runtime");
mkdirSync(outDir, { recursive: true });
copyFileSync(bundle.archivePath, join(outDir, "runtime.bin"));
writeFileSync(
  join(outDir, "manifest.json"),
  `${JSON.stringify({ hash: bundle.hash, archive: "runtime.bin" }, null, 2)}\n`,
  "utf8",
);
rmSync(archiveOutDir, { recursive: true, force: true });
console.log(`[build-web-ssh-runtime] embedded ${bundle.hash}`);
