import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertNoLinkEntries, webClientIdentity } from "./assemble-server-tarball.mjs";
import {
  requiredServerTarballMembers,
  verifyServerTarballContents,
} from "./verify-server-tarball-contents.mjs";

const execFileAsync = promisify(execFile);

void test("link validation returns a globally sorted inventory and rejects nested links", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "web-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "assets"));
  const files = [
    join(root, "index.html"),
    join(root, "assets", "app.js"),
    join(root, "assets.json"),
  ];
  for (const file of files) await writeFile(file, "fixture");
  assert.deepEqual(assertNoLinkEntries(root), files.toSorted());
  if (process.platform !== "win32") {
    await symlink(files[0], join(root, "assets", "linked"));
    assert.throws(() => assertNoLinkEntries(root), /symbolic link.*assets\/linked/u);
  }
});

void test("a Blood web client needs both Wasm modules under the index build hash", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "web-blood-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hash = "0123456789abcdef0123";
  const assets = join(root, "assets", hash);
  await mkdir(assets, { recursive: true });
  await writeFile(
    join(root, "index.html"),
    `<script type="module" src="./assets/${hash}/app.js"></script>`,
  );
  await writeFile(join(assets, "app.js"), "app");
  await writeFile(join(root, "manifest.webmanifest"), "{}");
  await writeFile(join(root, "service-worker.js"), "worker");
  await mkdir(join(root, "assets", "old"));
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  await writeFile(join(root, "assets", "old", "surface.wasm"), wasm);
  assert.throws(() => webClientIdentity(root), /surface.wasm/u);
  await writeFile(join(assets, "surface.wasm"), wasm);
  assert.throws(() => webClientIdentity(root), /kodaqr.wasm/u);
  await writeFile(join(assets, "kodaqr.wasm"), wasm);
  assert.equal(webClientIdentity(root).files, 7);
});

void test("nightly target inventory exempts Windows arm64 and includes both x64 hostd roles", async (t) => {
  const overlay = await mkdtemp(join(tmpdir(), "server-blood-"));
  t.after(() => rm(overlay, { recursive: true, force: true }));
  const targets = ["win32-arm64", "win32-x64"];
  await writeFile(join(overlay, "overlay.json"), JSON.stringify({ formatVersion: 1, targets }));
  const env = { PORACODE_RELEASE_CHANNEL: "nightly" };
  const members = requiredServerTarballMembers(overlay, targets, env);
  for (const [dir, slot] of [
    ["cli", "cli"],
    ["hostd", "hostd"],
    ["hostdb-writer", "hostdb-writer"],
    ["computer-use-helper", "computer-use"],
  ]) {
    for (const prefix of ["resources", "resources/blood-helpers"]) {
      assert(members.includes(`${prefix}/${dir}/manifest.json`));
      assert(members.includes(`${prefix}/${dir}/win32-x64/poracode-${slot}.exe`));
    }
  }
  for (const role of ["profile-owner", "shell-listener"]) {
    assert(members.includes(`resources/blood-helpers/hostd/win32-x64/poracode-${role}.exe`));
  }
  assert(!members.some((path) => path.includes("blood-helpers/") && path.includes("win32-arm64")));
});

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
      mkdir(join(stage, "lib"), { recursive: true }),
      mkdir(join(stage, "resources", "execd", "darwin-arm64"), { recursive: true }),
      mkdir(join(stage, "resources", "execd", "darwin-x64"), { recursive: true }),
      mkdir(join(stage, "resources", "credstore", "darwin-universal"), { recursive: true }),
      mkdir(join(stage, "resources", "hostdb-writer", "darwin-universal"), { recursive: true }),
      mkdir(join(stage, "resources", "hostd", "darwin-universal"), { recursive: true }),
      mkdir(join(stage, "resources", "cli", "darwin-universal"), { recursive: true }),
      mkdir(join(stage, "resources", "relay", "darwin-universal"), { recursive: true }),
      mkdir(overlay, { recursive: true }),
    ]);
    const sdk = "lib/node_modules/@anthropic-ai/claude-agent-sdk";
    await mkdir(join(stage, sdk), { recursive: true });
    await Promise.all([
      ...["package.json", "sdk.mjs", "LICENSE.md"].map((file) =>
        writeFile(join(stage, sdk, file), "sdk"),
      ),
      writeFile(join(stage, "npm-shrinkwrap.json"), "{}"),
      writeFile(join(stage, "lib", "sidecarEntry.cjs"), "module.exports = {};"),
      writeFile(join(stage, "renderer", "index.html"), "ok"),
      writeFile(
        join(stage, "resources", "wsl-helpers", "pi-mcp-extension.mjs"),
        "export default {};",
      ),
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
      writeFile(join(stage, "resources", "cli", "manifest.json"), "{}"),
      writeFile(join(stage, "resources", "cli", "darwin-universal", "poracode-cli"), "universal"),
      writeFile(join(stage, "resources", "relay", "manifest.json"), "{}"),
      writeFile(
        join(stage, "resources", "relay", "darwin-universal", "poracode-relay"),
        "universal",
      ),
      writeFile(
        join(stage, "resources", "hostdb-writer", "darwin-universal", "poracode-hostdb-writer"),
        "universal",
      ),
      writeFile(
        join(overlay, "overlay.json"),
        JSON.stringify({
          formatVersion: 1,
          targets: ["darwin-arm64", "darwin-x64"],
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

    for (const [member, pattern] of [
      ["lib/sidecarEntry.cjs", /lib\/sidecarEntry\.cjs/u],
      [`${sdk}/sdk.mjs`, /claude-agent-sdk\/sdk\.mjs/u],
      [
        "resources/wsl-helpers/pi-mcp-extension.mjs",
        /resources\/wsl-helpers\/pi-mcp-extension\.mjs/u,
      ],
    ]) {
      await rm(join(stage, member));
      await execFileAsync("tar", ["-czf", tarball, "-C", stage, "."]);
      assert.throws(
        () =>
          verifyServerTarballContents({ tarball, overlayRoot: overlay, targets: ["darwin-arm64"] }),
        pattern,
      );
      await writeFile(join(stage, member), "restored");
    }

    await rm(join(overlay, "overlay.json"));
    await execFileAsync("tar", ["-czf", tarball, "-C", stage, "."]);
    assert.throws(
      () =>
        verifyServerTarballContents({
          tarball,
          overlayRoot: overlay,
          targets: ["darwin-arm64"],
        }),
      /native-overlay\/overlay\.json/u,
    );

    // Missing host helpers must fail the release gate, not ship a server that
    // silently falls back to TypeScript migrations and file custody.
    await writeFile(
      join(overlay, "overlay.json"),
      JSON.stringify({
        formatVersion: 1,
        targets: ["darwin-arm64", "darwin-x64"],
      }),
    );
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

void test("required members include Windows server native and host helper paths", async () => {
  const overlay = await mkdtemp(join(tmpdir(), "poracode-tarball-win-members-"));
  try {
    await writeFile(
      join(overlay, "overlay.json"),
      JSON.stringify({
        formatVersion: 1,
        targets: ["win32-x64"],
      }),
    );
    const required = requiredServerTarballMembers(overlay, ["win32-x64"]);
    for (const member of [
      "native-overlay/overlay.json",
      "lib/sidecarEntry.cjs",
      "resources/wsl-helpers/pi-mcp-extension.mjs",
      "resources/service-launcher/manifest.json",
      "resources/service-launcher/win32-x64/service-launcher-v1.exe",
      "resources/pty-job-owner/manifest.json",
      "resources/pty-job-owner/win32-x64/poracode-pty-job-owner.exe",
      "resources/execd/manifest.json",
      "resources/execd/win32-x64/execd-v1.exe",
      "resources/credstore/manifest.json",
      "resources/credstore/win32-x64/poracode-credstore.exe",
      "resources/hostdb-writer/manifest.json",
      "resources/hostd/manifest.json",
      "resources/hostdb-writer/win32-x64/poracode-hostdb-writer.exe",
      "resources/hostd/win32-x64/poracode-hostd.exe",
      "resources/cli/manifest.json",
      "resources/cli/win32-x64/poracode-cli.exe",
      "resources/relay/manifest.json",
      "resources/relay/win32-x64/poracode-relay.exe",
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

void test("the dual Linux inventory requires both Blood architectures and keeps the Rust build-host driver", async (t) => {
  const overlay = await mkdtemp(join(tmpdir(), "server-linux-"));
  t.after(() => rm(overlay, { recursive: true, force: true }));
  const targets = ["linux-x64", "linux-arm64"];
  await writeFile(join(overlay, "overlay.json"), JSON.stringify({ formatVersion: 1, targets }));
  const members = requiredServerTarballMembers(overlay, targets, {
    PORACODE_RELEASE_CHANNEL: "nightly",
  });
  assert(members.includes("resources/computer-use-helper/linux-x64/poracode-computer-use"));
  for (const target of targets) {
    assert(
      members.includes(
        `resources/blood-helpers/computer-use-helper/${target}/poracode-computer-use`,
      ),
    );
    assert(members.includes(`resources/blood-helpers/cli/${target}/poracode-cli`));
  }
});
