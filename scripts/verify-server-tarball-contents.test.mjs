import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  requiredServerTarballMembers,
  verifyServerTarballContents,
} from "./verify-server-tarball-contents.mjs";

const execFileAsync = promisify(execFile);

void test("the command-line entrypoint fails closed", () => {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("./verify-server-tarball-contents.mjs", import.meta.url)),
      "--tarball",
      join(tmpdir(), "poracode-definitely-missing.tar.gz"),
      "--overlay-root",
      tmpdir(),
      "--target",
      "darwin-arm64",
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(result.status, 0, "the CLI must execute verification rather than exit silently");
});

void test("tarball verification follows host and cross-target overlay manifest paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "poracode-tarball-verify-"));
  const stage = join(root, "stage");
  const overlay = join(stage, "native-overlay");
  const tarball = join(root, "server.tar.gz");
  try {
    for (const [name, dir] of [
      ["chrome-native-host", "chrome-native-host"],
      ["hook", "wsl-helpers/hook"],
      ["usage-scanner", "wsl-helpers/usage-scanner"],
      ["mcp-relay", "wsl-helpers/mcp-relay"],
      ["git-helper", "wsl-helpers/git-helper"],
    ]) {
      const folder = join(stage, "resources", dir);
      await mkdir(join(folder, "darwin-universal"), { recursive: true });
      await writeFile(join(folder, "manifest.json"), "{}");
      await writeFile(join(folder, "darwin-universal", "poracode-" + name), "universal");
    }
    await Promise.all([
      mkdir(join(stage, "renderer"), { recursive: true }),
      mkdir(join(stage, "resources", "execd", "darwin-arm64"), { recursive: true }),
      mkdir(join(stage, "resources", "execd", "darwin-x64"), { recursive: true }),
      mkdir(join(stage, "resources", "credstore", "darwin-universal"), { recursive: true }),
      mkdir(join(stage, "resources", "hostdb-writer", "darwin-universal"), { recursive: true }),
      mkdir(join(stage, "resources", "hostd", "darwin-universal"), { recursive: true }),
      mkdir(join(overlay, "better-sqlite3"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(stage, "npm-shrinkwrap.json"), "{}"),
      writeFile(join(stage, "renderer", "index.html"), "ok"),
      writeFile(join(overlay, "better_sqlite3.node"), "host"),
      writeFile(join(overlay, "better-sqlite3", "darwin-x64.node"), "cross"),
      writeFile(join(stage, "resources", "execd", "manifest.json"), "{}"),
      writeFile(join(stage, "resources", "execd", "darwin-arm64", "execd-v1"), "host"),
      writeFile(join(stage, "resources", "execd", "darwin-x64", "execd-v1"), "cross"),
      writeFile(join(stage, "resources", "credstore", "manifest.json"), "{}"),
      writeFile(
        join(stage, "resources", "credstore", "darwin-universal", "poracode-credstore"),
        "universal",
      ),
      writeFile(join(stage, "resources", "hostdb-writer", "manifest.json"), "{}"),
      writeFile(join(stage, "resources", "hostd", "manifest.json"), "{}"),
      writeFile(
        join(stage, "resources", "hostd", "darwin-universal", "poracode-hostd"),
        "universal",
      ),
      writeFile(
        join(stage, "resources", "hostdb-writer", "darwin-universal", "poracode-hostdb-writer"),
        "universal",
      ),
      writeFile(
        join(overlay, "better-sqlite3", "overlay.json"),
        JSON.stringify({
          formatVersion: 1,
          targets: [
            { dir: "darwin-arm64", file: "better_sqlite3.node" },
            { dir: "darwin-x64", file: "better-sqlite3/darwin-x64.node" },
          ],
        }),
      ),
    ]);
    await execFileAsync("tar", ["-czf", tarball, "-C", stage, "."]);
    assert.doesNotThrow(() =>
      verifyServerTarballContents({
        tarball,
        overlayRoot: overlay,
        targets: ["darwin-arm64", "darwin-x64"],
      }),
    );

    await rm(join(overlay, "better_sqlite3.node"));
    await execFileAsync("tar", ["-czf", tarball, "-C", stage, "."]);
    assert.throws(
      () =>
        verifyServerTarballContents({
          tarball,
          overlayRoot: overlay,
          targets: ["darwin-arm64"],
        }),
      /native-overlay\/better_sqlite3\.node/u,
    );

    // Missing host helpers must fail the release gate, not ship a server that
    // silently falls back to TypeScript migrations and file custody.
    await writeFile(join(overlay, "better_sqlite3.node"), "host");
    await rm(
      join(stage, "resources", "hostdb-writer", "darwin-universal", "poracode-hostdb-writer"),
    );
    await execFileAsync("tar", ["-czf", tarball, "-C", stage, "."]);
    assert.throws(
      () =>
        verifyServerTarballContents({
          tarball,
          overlayRoot: overlay,
          targets: ["darwin-arm64"],
        }),
      /resources\/hostdb-writer\/darwin-universal\/poracode-hostdb-writer/u,
    );
  } finally {
    assert.equal(dirname(await realpath(root)), await realpath(tmpdir()));
    await rm(root, { recursive: true, force: true });
  }
});

void test("required members include nested Windows overlay names as /-separated paths", async () => {
  const overlay = await mkdtemp(join(tmpdir(), "poracode-tarball-win-members-"));
  try {
    await mkdir(join(overlay, "better-sqlite3"), { recursive: true });
    await writeFile(
      join(overlay, "better-sqlite3", "overlay.json"),
      JSON.stringify({
        formatVersion: 1,
        targets: [{ dir: "win32-x64", file: "better-sqlite3/win32-x64.node" }],
      }),
    );
    const required = requiredServerTarballMembers(overlay, ["win32-x64"]);
    for (const member of [
      "native-overlay/better-sqlite3/win32-x64.node",
      "resources/service-launcher/manifest.json",
      "resources/service-launcher/win32-x64/service-launcher-v1.exe",
      "resources/pty-job-owner/manifest.json",
      "resources/pty-job-owner/win32-x64/pty-job-owner-v1.exe",
      "resources/execd/manifest.json",
      "resources/execd/win32-x64/execd-v1.exe",
      "resources/credstore/manifest.json",
      "resources/credstore/win32-x64/poracode-credstore.exe",
      "resources/hostdb-writer/manifest.json",
      "resources/hostd/manifest.json",
      "resources/hostdb-writer/win32-x64/poracode-hostdb-writer.exe",
      "resources/hostd/win32-x64/poracode-hostd.exe",
      "resources/wsl-helpers/mcp-relay/manifest.json",
      "resources/wsl-helpers/mcp-relay/win32-x64/poracode-mcp-relay.exe",
      "resources/wsl-helpers/git-helper/manifest.json",
      "resources/wsl-helpers/git-helper/win32-x64/poracode-git-helper.exe",
    ]) {
      assert.ok(required.includes(member), `${member} must be required`);
    }
  } finally {
    assert.equal(dirname(await realpath(overlay)), await realpath(tmpdir()));
    await rm(overlay, { recursive: true, force: true });
  }
});
