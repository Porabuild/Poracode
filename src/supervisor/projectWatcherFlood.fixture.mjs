// Isolated writer for projectWatcherWorker.test.ts. Keep the watcher event loop free.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const paths = [
  ["src", "ts"],
  ["node_modules/a", "js"],
  ["native/a/target/debug", "rmeta"],
  [".poracode/worktrees/topic/src", "ts"],
];
const roots = process.argv.slice(3);
if (process.argv[2] === "seed") {
  for (const root of roots) {
    for (const [path, ext] of paths) {
      mkdirSync(join(root, path), { recursive: true });
      for (let slot = 0; slot < 128; slot++)
        writeFileSync(join(root, path, slot + "." + ext), "base\n");
    }
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(root, ".git/index.lock"), "");
  }
} else {
  for (let iteration = 0; iteration < 600; iteration++)
    for (const root of roots) {
      const slot = iteration % 128;
      for (const [path, ext] of paths) appendFileSync(join(root, path, slot + "." + ext), "x\n");
      writeFileSync(join(root, ".git/index.lock"), String(iteration));
    }
  for (const root of roots) writeFileSync(join(root, ".git/HEAD"), "ref: refs/heads/changed\n");
}
