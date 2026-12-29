import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { _electron as electron } from "playwright";
import { assertSmokeDesktopUnlocked } from "../.agents/skills/interactive-testing/scripts/smoke-desktop-state.mjs";
import { stopOwnedProcess } from "../.agents/skills/interactive-testing/scripts/smoke-owned-process.mjs";
import { validateDesktopManifest } from "../packages/poracode-cli/lib/desktopBundle.mjs";

const evidence = resolve("tmp/desktop-launch");

async function bounded(operation, ms, label) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function checkWindow(page, channel, host, blockedPort) {
  await page.locator("[data-poracode-shell-content]").waitFor();
  const state = await page.evaluate(async () => {
    const [projects, pairing] = await Promise.all([
      window.poracode.dbGetProjects(),
      window.poracode.getRemoteAccessPairing(),
    ]);
    // Never return pairing credentials to the test process or CI logs.
    return {
      channel: window.poracodeHost.channel,
      kind: window.poracodeHost.windowKind,
      projects: Array.isArray(projects),
      status: pairing.status,
      lan: Boolean(pairing.lanHttpBaseUrl),
      port: pairing.localHttpBaseUrl ? Number(new URL(pairing.localHttpBaseUrl).port) : null,
    };
  });
  assert.equal(state.channel, channel);
  assert.equal(state.kind, "main");
  assert.ok(state.projects, "Desktop database did not respond");
  assert.equal(state.status, blockedPort ? "ready" : "disabled");
  if (blockedPort) {
    assert.equal(state.lan, host === "0.0.0.0");
    assert.ok(state.port > 0 && state.port !== blockedPort, "Unavailable port was not replaced");
  }

  // First launch can put discovery over the welcome screen. Exercise the
  // actual controls and check their effects without the development bridge.
  const discovery = page.locator("button[data-discovery-primary-action]");
  const welcome = page.locator(".poracode-welcome-page.fixed");
  if (!blockedPort) {
    await page.addLocatorHandler(discovery, (button) => button.click());
    await welcome.locator("button.poracode-welcome-button").first().click();
  }
  await welcome.waitFor({ state: "hidden" });
  await page.locator(".poracode-shell main").waitFor();
}

export function hasTerminalResponse(data) {
  return (
    typeof data === "string" &&
    stripVTControlCharacters(data)
      .split(/[\r\n]+/u)
      .some((line) => line.trim() === "PORACODE_SMOKE_OK")
  );
}

async function checkTerminal(page, root) {
  const shellId = "release-qualification-shell";
  await page.evaluate(
    async ({ id, directory, platform }) => {
      await window.poracode.startShell({
        shellId: id,
        projectLocation: { kind: platform === "win32" ? "windows" : "posix", path: directory },
        initialSize: { cols: 100, rows: 30 },
      });
    },
    { id: shellId, directory: root, platform: process.platform },
  );
  try {
    await page.evaluate(
      async (threadId) =>
        window.poracode.writeTerminal({ threadId, data: "echo PORACODE_SMOKE_OK\r" }),
      shellId,
    );
    const deadline = performance.now() + 15_000;
    while (performance.now() < deadline) {
      const snapshot = await page.evaluate(
        (threadId) => window.poracode.readTerminalSnapshot({ threadId }),
        shellId,
      );
      if (hasTerminalResponse(snapshot?.data)) return;
      if (snapshot?.processState === "exited") break;
      await delay(100);
    }
    throw new Error("Packaged shell failed to return the expected output");
  } finally {
    await page.evaluate(async (threadId) => {
      const result = await window.poracode.closeThreadConfirmed({ threadId });
      if (!result.confirmed) throw new Error("Shell retirement was not confirmed");
    }, shellId);
  }
}

export async function checkDiscovery(page) {
  const result = await page.evaluate(async () => window.poracode.refreshAgentStatuses([]));
  assert.ok(Array.isArray(result.windows) && Array.isArray(result.wsl), "Invalid agent inventory");
  assert.ok(result.windows.length > 0, "Packaged host returned no agent inventory");
  assert.ok(
    result.windows.every((agent) => typeof agent.kind === "string"),
    "Invalid agent status",
  );
}

async function launch({ executablePath, channel, version, root }, phase, host, blockedPort) {
  const started = performance.now();
  const log = [];
  let child;
  let page;
  try {
    const app = await electron.launch({
      executablePath,
      cwd: root,
      timeout: 30_000,
      args: [
        `--user-data-dir=${join(root, "profile", "userData")}`,
        "--use-mock-keychain",
        "--password-store=basic",
      ],
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        APPDATA: join(root, "AppData", "Roaming"),
        LOCALAPPDATA: join(root, "AppData", "Local"),
        PORACODE_BASE_DIR: join(root, "profile"),
        PORACODE_TELEMETRY_ENABLED: "0",
        PORACODE_MOCK_AGENTS: "1",
        PORACODE_CHROME_NATIVE_HOST: "0",
        PORACODE_STARTUP_FAILURE_MODE: "quiet",
        PORACODE_REMOTE_ACCESS_HOST: host === "127.0.0.1" ? host : "",
        // Preserve the saved Tailscale preference without configuring a real tailnet.
        PORACODE_REMOTE_ACCESS_ADVERTISED_HOST: "192.0.2.1",
      },
    });
    child = app.process();
    child.stderr.on("data", (chunk) => log.push(String(chunk)));
    const errors = [];
    app.context().on("weberror", (event) => errors.push(event.error().message));
    await bounded(
      (async () => {
        page = await app.firstWindow();
        assert.deepEqual(
          await app.evaluate(({ app: desktop }) => [desktop.isPackaged, desktop.getVersion()]),
          [true, version],
        );
        await checkWindow(page, channel, host, blockedPort);
        if (phase === "clean") {
          await checkDiscovery(page);
          await checkTerminal(page, root);
        }
        assert.deepEqual(errors, []);
      })(),
      45_000,
      `${phase} desktop readiness`,
    );
    await bounded(app.close(), 15_000, "Desktop shutdown");
    assert.equal(child.exitCode, 0, "Desktop did not exit cleanly");
    console.log(
      `Packaged desktop ${phase} passed in ${Math.round(performance.now() - started)} ms`,
    );
  } catch (error) {
    await mkdir(evidence, { recursive: true });
    await page?.screenshot({ path: join(evidence, `${phase}.png`), timeout: 3000 }).catch(() => {});
    await writeFile(join(evidence, `${phase}.log`), [error.stack, ...log].join("\n"));
    throw error;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null)
      await stopOwnedProcess(child);
  }
}

export async function seedUpgrade(dataRoot, host, port) {
  const settings = join(dataRoot, "settings.json");
  const previous = JSON.parse(await readFile(settings, "utf8"));
  // Recreate the previous desktop settings format on the database and
  // credential store just created by this exact package.
  delete previous.remoteAccessLanAllowed;
  await writeFile(
    settings,
    JSON.stringify({
      ...previous,
      remoteAccessEnabled: true,
      remoteAccessLanEnabled: true,
      remoteAccessTailscaleHttps: true,
    }),
  );
  await writeFile(
    join(dataRoot, "remote-access-port.json"),
    JSON.stringify({ version: 1, ports: { [host]: port } }),
  );
}

/** Run the packaged terminal command. It starts the native program, not Electron. */
export function checkCommand(resources, manifest) {
  const launcher = join(resources, ...manifest.files[0].path.split("/"));
  const windows = manifest.platform === "win32";
  // Windows needs cmd.exe for a .cmd file, and the quotes for its path.
  const result = windows
    ? spawnSync(`"${launcher}" --version`, { shell: true, encoding: "utf8", timeout: 30_000 })
    : spawnSync(launcher, ["--version"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, `Packaged command failed: ${result.stderr}`);
  assert.equal(result.stdout.trim(), manifest.appVersion, "Packaged command has another version");
}

async function main(bundle, channel, version, reservedPort) {
  const mac = process.platform === "darwin";
  const resources = resolve(bundle, mac ? "Contents/Resources" : "resources");
  const manifest = JSON.parse(await readFile(join(resources, "desktop-cli/manifest.json"), "utf8"));
  validateDesktopManifest(manifest);
  assert.equal(manifest.platform, process.platform);
  assert.equal(manifest.channel, channel);
  assert.equal(manifest.appVersion, version);
  checkCommand(resources, manifest);
  const executablePath = resolve(bundle, mac ? "Contents/MacOS" : ".", manifest.executableName);
  const parent = join(homedir(), ".poracode-smoke");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "release-"));
  const options = { executablePath, channel, version, root };
  const busy = createServer((socket) => socket.destroy());
  try {
    assertSmokeDesktopUnlocked({ sessionRoot: root });
    await mkdir(join(root, "AppData", "Roaming"), { recursive: true });
    await mkdir(join(root, "AppData", "Local"), { recursive: true });
    await launch(options, "clean", "");
    // Only the disposable hosted runners should expose the LAN listener.
    const host = process.env.GITHUB_ACTIONS === "true" ? "0.0.0.0" : "127.0.0.1";
    busy.listen(0, host);
    await once(busy, "listening");
    const port = busy.address().port;
    const dataRoot = join(root, "profile.host-v1");
    await seedUpgrade(dataRoot, host, port);
    await launch(options, "upgrade", host, port);
    if (reservedPort) {
      await seedUpgrade(dataRoot, "127.0.0.1", Number(reservedPort));
      await launch(options, "reserved-port", "127.0.0.1", Number(reservedPort));
    }
  } finally {
    busy.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main) await main(...process.argv.slice(2));
