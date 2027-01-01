import { captureLayout } from "./scene-report.mjs";
// Run through scripts/visual_parity.py with an isolated, managed mock session.
import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { chromium } from "playwright";
import { repo, isolated } from "./host.mjs";
import { deepScenes } from "./deep-scenes.mjs";
import { sheet, webScale } from "./compare.mjs";
import {
  portScene,
  desktopListeners,
  showDesktopPorts,
  showPairedPorts,
} from "./ports-capture.mjs";
import { verifyFork } from "./fork.mjs";
import { observeBrowserMirror, verifyBrowserMirror } from "./browser-mirror.mjs";
import {
  requestEvent,
  resolveEvent,
  requestScene,
  requestStream,
  promptReady,
  desktopPrompt,
} from "./request-capture.mjs";
import { managedExchangeBudget } from "./capture-budget.mjs";
import {
  captureControls,
  settingsDestination,
  settleReference,
  reachSettingsDestination,
} from "./visual-controls.mjs";

const [manifest, scenes, dimensions, themes] = process.argv.slice(2);
const session = JSON.parse(await readFile(manifest, "utf8"));
assert.equal(session.mode, "mock");
assert.equal(session.state, "ready");
assert.equal(await realpath(session.root), await realpath(dirname(manifest)));
assert.equal(await realpath(session.repoRoot), await realpath(repo));
const pair = managedExchangeBudget(session.root);
const root = join(repo, "tmp/pr-shots/blood");
const profileScene = (scene) =>
  scene === "settings-profile" ||
  scene === "settings-profile-costs" ||
  scene === "settings-profile-share";
const projectCreation = (scene) => ["project-add", "project-new", "project-clone"].includes(scene);
const desktopOnly = new Set(["settings-profile-share", "settings-mcp-import"]);
const hostSections = {
  "settings-plugins": {
    id: "plugins",
    label: "Plugins",
    hint: "Skill and MCP bundles",
    control: "Refresh",
  },
  "settings-experimental": {
    id: "experimental",
    label: "Experimental",
    role: "switch",
    control: "Blood Backend",
  },
  "settings-notifications": {
    id: "notifications",
    label: "Notifications",
    hint: "Alerts when threads need you",
    devicePage: true,
    control: "Enable notifications",
    role: "switch",
  },
  "settings-crews": {
    id: "crews",
    label: "Crews",
    hint: "Saved crews for the model picker",
    control: "New crew",
  },
  "settings-usage": {
    id: "usage",
    label: "Provider Usage",
    hint: "Tracking and display",
    control: "Visible in sidebar",
  },
  "settings-archived": {
    id: "archived",
    label: "Archived Threads",
    hint: "Restore or delete",
    control: "Restore thread",
  },
  "settings-search": {
    id: "search",
    label: "Search",
    hint: "File search exclusions",
    role: "switch",
    control: "Use ignore files",
  },
  "settings-ai": {
    id: "ai",
    label: "AI Helpers",
    hint: "Title, commit, and conflict models",
    control: "Disabled",
    role: "radio",
  },
  "settings-worktrees": {
    id: "worktrees",
    label: "Worktrees",
    hint: "Storage location and base folder",
    control: "Choose worktree base folder",
  },
  "settings-terminal": {
    id: "terminal",
    label: "Terminal",
    hint: "Fonts and scrolling",
    devicePage: true,
    control: "Collapse terminal composer",
    role: "switch",
  },
  "settings-git": {
    id: "git",
    label: "Git",
    hint: "Pull request defaults",
    control: "Create PR action",
  },
  "settings-threads": {
    id: "threads",
    label: "Threads",
    hint: "Follow-up and archive behavior",
    control: "Open GitHub pull requests in Poracode",
    role: "switch",
  },
  "settings-mcp-import": {
    id: "mcpServers",
    label: "MCP Servers",
    control: "Import MCP servers",
  },
  "settings-skills": {
    id: "skills",
    label: "Skills",
    hint: "Shared skills across agents",
    control: "Skills location",
  },
  "settings-memory": {
    id: "memory",
    label: "Memory",
    hint: "Shared notes across providers",
    control: "Manage memories",
  },
  "settings-mcp": {
    id: "mcpServers",
    label: "MCP Servers",
    hint: "Configured MCP servers",
    control: "Add MCP server",
  },
};
function settingsTarget(scene) {
  if (profileScene(scene))
    return { id: "profile", label: "Profile", hint: "Identity and usage stats" };
  if (scene === "settings-appearance")
    return {
      id: "appearance",
      label: "Appearance",
      hint: "Theme and chat font size",
      control: "System",
    };
  if (scene === "settings" || scene === "settings-general")
    return {
      id: "general",
      label: "General",
      hint: "Language, home scope, and shortcuts",
      control: "Language",
    };
  return hostSections[scene];
}
const settingsScene = (scene) => !!settingsTarget(scene);
const hostSection = (scene) => profileScene(scene) || !!hostSections[scene];
// Some pages read host capabilities but live at the top level on phones.
const desktopIndex = (scene) => hostSection(scene) && !hostSections[scene]?.devicePage;
const serverMenu = (scene) => scene === "tools-servers" || scene === "draft-servers";
const addMenu = (scene) => scene === "tools-add" || serverMenu(scene);
const rich = (scene) => scene === "tools" || scene === "tools-add" || scene === "tools-servers";
const threadPanes = ["terminal-panel", "prompt-rail", "thread-docks"];
const threadPane = (scene) => threadPanes.includes(scene);
const threadName = (scene) =>
  scene === "workflow"
    ? "Draft workflow"
    : scene === "prompt-rail"
      ? "Prompt rail"
      : rich(scene)
        ? "Workspace review"
        : "Fork smoke source";
const editorScene = (scene) =>
  scene === "editor" || scene === "editor-inline" || scene === "editor-git";
const onThread = (scene) =>
  requestScene(scene) ||
  portScene(scene) ||
  rich(scene) ||
  editorScene(scene) ||
  threadPane(scene) ||
  ["thread", "thread-open", "workflow", "git", "diff", "diff-comment"].includes(scene);
const projectScene = (scene) =>
  scene === "project-settings" ||
  scene === "project-search" ||
  scene === "project-mcp" ||
  scene === "project-memory" ||
  scene === "project-skills";
const reviewScenes = ["pr-summary", "pr-timeline", "pr-changes"];
const pullRequestScene = (scene) => scene === "pull-requests" || reviewScenes.includes(scene);
const utilityScenes = [
  "editor",
  "editor-inline",
  "editor-git",
  "gh-actions",
  "project-settings",
  "project-search",
  "project-mcp",
  "project-memory",
  "project-skills",
  "automations",
  "pull-requests",
  ...reviewScenes,
];
const openPatch = (scene) => scene === "diff" || scene === "diff-comment";
const gitPane = (scene) => scene === "git" || openPatch(scene) || scene === "editor-git";
let profile;
const buttons = {
  "model-picker": ["Select model", "card/tools/model"],
  effort: ["Effort and context", "card/tools/effort"],
  permissions: ["Select", "card/tools/permissions"],
  "project-picker": ["Switch project", "target/project"],
};
const button = (page, name) => page.getByRole("button", { name, exact: true }).first();
const electronBrowser = await chromium.connectOverCDP("http://127.0.0.1:" + session.cdpPort);
const electron = electronBrowser
  .contexts()
  .flatMap((c) => c.pages())
  .find((p) => p.url() === session.appUrl);
assert.ok(electron, "The managed renderer must have one matching main window");

async function link() {
  const { endpoint, pairingUrl } = await electron.evaluate(() =>
    window.poracode.getManagedLoopbackBootstrap(),
  );
  const url = new URL(pairingUrl);
  assert.ok(url.hostname === "127.0.0.1" && url.origin === new URL(endpoint).origin);
  assert.ok(new URLSearchParams(url.hash.slice(1)).has("token"));
  return url;
}

async function nativeCapture(thread, selected) {
  const executable = join(repo, "tmp/blood/kit/native");
  const env = isolated(profile);
  const plans = [];
  const listeners = selected.some(portScene) ? await desktopListeners(electron) : "";
  if (selected.some(onThread) || selected.some(projectScene))
    env.PORACODE_CAPTURE_THREAD_ID = thread;
  const pane = selected.find(
    (name) => projectCreation(name) || utilityScenes.includes(name) || threadPane(name),
  );
  if (pane) env.PORACODE_CAPTURE_PANE = pane;
  if (selected.some(profileScene)) env.PORACODE_CAPTURE_PANE = "settings-profile";
  const section = selected.find((scene) => hostSections[scene]);
  if (section) env.PORACODE_CAPTURE_PANE = section;
  if (selected.includes("workflow")) env.PORACODE_CAPTURE_PANE = "workflow";
  if (!pane && selected.some(gitPane))
    env.PORACODE_CAPTURE_PANE = selected.some(openPatch) ? "diff" : "git";
  for (const theme of themes.split(",")) {
    for (const size of dimensions.split(",")) {
      const [width, height] = size.split("x").map(Number);
      for (const scene of selected) {
        const dir = join(root, scene, theme, size);
        await mkdir(dir, { recursive: true });
        const file = join(dir, "desktop.png");
        const plan = { width, height, scene, theme, file, tree: join(dir, "desktop.json") };
        if (portScene(scene)) plan.listeners = listeners;
        if (requestScene(scene)) plan.runtime = JSON.stringify(requestEvent(scene, thread));
        if (buttons[scene] || addMenu(scene)) {
          plan.script = join(profile, scene + ".json");
          await writeFile(
            plan.script,
            JSON.stringify({
              events: [
                {
                  t: 0.01,
                  type: "activate",
                  key:
                    "surface/workspace/body/stage/compose/" +
                    (addMenu(scene) ? "card/tools/add-file/add" : buttons[scene][1]) +
                    "/action",
                },
                ...(serverMenu(scene)
                  ? [
                      {
                        t: 0.035,
                        type: "activate",
                        key: "surface/add-menu/place/panel/list/servers/item/action",
                      },
                    ]
                  : []),
              ],
            }),
          );
        }
        plans.push(plan);
      }
    }
  }
  env.PORACODE_CAPTURE_SET = join(profile, "captures.json");
  await writeFile(env.PORACODE_CAPTURE_SET, JSON.stringify(plans));
  const task = await pair(async () =>
    spawnSync(executable, ["--scene", "remote", "--snap", plans[0].file], {
      input: (await link()).href,
      cwd: profile,
      env,
      timeout: 30000 + plans.length * 2000,
    }),
  );
  assert.equal(task.status, 0, "Desktop capture failed " + task.stderr.toString().slice(0, 320));
  assert.ok(task.stdout.toString().includes("Managed session connected."));
}

async function press(page, target) {
  // The accessibility projection is transparent to pointers. Hit the actual
  // presented rectangle so Blood resolves the owner just as a user would.
  await target.waitFor({ timeout: 7000 });
  const rect = await target.boundingBox();
  assert.ok(rect && rect.width > 0 && rect.height > 0);
  await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
}

async function addReviewNote(page, reference) {
  if (reference) {
    // The React widget opens on mousedown. Its hover target can be
    // clipped by the narrow native panel while the row stays mounted.
    const add = page
      .locator("tr.diff-line")
      .filter({ hasText: "Use the worktree selected in the draft." })
      .locator("button.diff-add-widget")
      .last();
    await add.waitFor({ state: "attached", timeout: 7000 });
    await add.dispatchEvent("mousedown", { button: 0 });
  } else {
    const add = page.getByRole("button", { name: "Leave a comment", exact: true });
    await add.last().waitFor({ timeout: 7000 });
    assert.equal(await add.count(), 3);
    await press(page, add.last());
  }
  await page
    .getByRole("textbox", { name: "Review comment", exact: true })
    .waitFor({ timeout: 7000 });
}

async function closeReviewNote(page, reference) {
  const field = page.getByRole("textbox", { name: "Review comment", exact: true });
  if (!(await field.isVisible())) return;
  const cancel = page.getByRole("button", { name: "Cancel", exact: true }).last();
  if (reference) await cancel.evaluate((node) => node.click());
  else await press(page, cancel);
  await field.waitFor({ state: "detached", timeout: 7000 });
}

function referenceThread(page, title = "Fork smoke source") {
  // The collapsed desktop rail exposes the thread title as its accessible
  // name. A phone and a wide sidebar also paint a visible text label.
  return page
    .getByText(title, { exact: true })
    .or(page.getByRole("button", { name: title, exact: true }))
    .filter({ visible: true })
    .first();
}

async function browserClient(
  browser,
  viewport,
  colorScheme,
  reference,
  settings = {},
  prompt = false,
  livePrompt = false,
) {
  const page = await browser.newPage({
    viewport,
    colorScheme,
    deviceScaleFactor: webScale(viewport.width),
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  const mirror =
    process.env.PORACODE_BLOOD_VERIFY_BROWSER === "1" && !reference
      ? observeBrowserMirror(page)
      : null;
  const path = reference ? "tmp/blood/pwa" : "dist/web-blood";
  const url = await link();
  const failures = [];
  try {
    // Fulfill only the compiled static shell at the test owner's origin.
    // The browser's normal HTTP and WebSocket requests still reach hostd.
    // Chromium labels a synthetic top-level document as public, so scope
    // loopback permission to this ephemeral context and this exact origin.
    await page.addInitScript(
      (preferences) => {
        // Browser appearance is device-local. Exercise the same persisted
        // preference that the renderer itself reads on first paint.
        localStorage.setItem("poracode-shared-settings", JSON.stringify(preferences));
      },
      { themeMode: colorScheme, ...settings },
    );
    if (prompt) {
      // Seed just the undecided browser permission. Both clients read
      // their own device notification setting and the same live owner.
      await page.addInitScript(() => {
        Object.defineProperty(globalThis, "Notification", {
          configurable: true,
          value: {
            permission: "default",
            requestPermission() {
              throw Error("Unexpected permission request");
            },
          },
        });
        if (typeof PushManager === "undefined")
          Object.defineProperty(globalThis, "PushManager", { value: class PushManager {} });
      });
    }
    if (!reference)
      await page.addInitScript(() => {
        const copies = [];
        // No interaction with the workstation's system clipboard.
        Object.defineProperty(navigator, "clipboard", {
          value: {
            writeText: async (text) => {
              copies.push(text);
            },
          },
        });
        Object.defineProperty(window, "capturedCopies", { value: copies });
      });
    if (!reference)
      await page.addInitScript(() => {
        window.__captureBloodLayout = true;
      });
    await page.context().grantPermissions(["local-network-access"], { origin: url.origin });
    await page.route("**/*", async (route) => {
      const requested = new URL(route.request().url());
      if (requested.origin !== url.origin) return route.abort();
      const p = requested.pathname;
      if (
        p.startsWith("/api/") ||
        p.startsWith("/.well-known/") ||
        p.startsWith("/oauth/") ||
        p === "/ws"
      )
        return route.continue();
      const local = resolve(repo, path, p === "/" ? "index.html" : p.slice(1));
      if (!local.startsWith(resolve(repo, path) + "/")) return route.abort();
      return route.fulfill({ path: local });
    });
    page.on("pageerror", (err) => failures.push(err.name));
    const requests = [];
    page.on("response", (response) => {
      const pathname = new URL(response.url()).pathname;
      if (
        pathname === "/oauth/token" ||
        pathname.startsWith("/api/") ||
        pathname.startsWith("/.well-known/")
      ) {
        requests.push([response.status(), pathname.split("/").slice(1, 3).join("/")]);
      }
    });
    const deliver = livePrompt ? await requestStream(page) : null;
    const ready = page.waitForResponse(
      (resp) => {
        const pathName = new URL(resp.url()).pathname;
        return pathName === "/api/agent-statuses" || (pathName === "/oauth/token" && !resp.ok());
      },
      { timeout: 15000 },
    );
    const navigation = page.goto(url.href, { waitUntil: "domcontentloaded" });
    await Promise.all([navigation, ready])
      .then(([, response]) => {
        assert.ok(response.ok(), "Client bootstrap rejected with HTTP " + response.status());
      })
      .catch((error) => {
        console.error(
          reference ? "React bootstrap" : "Wasm bootstrap",
          JSON.stringify({ requests: requests.slice(-12), failures }),
        );
        throw error;
      });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await page.waitForFunction(
      (small) => document.documentElement.hasAttribute("data-compact-layout") === small,
      viewport.width < 768,
    );
    if (reference) {
      // Wait until the connection toast has actually finished before
      // measuring the page under it. A new client may still be mounting.
      if (!prompt) await referenceThread(page).waitFor({ timeout: 7000 });
      await page
        .getByText("Connected", { exact: true })
        .first()
        .waitFor({ state: "hidden", timeout: 7000 });
    }
    await page.waitForFunction(
      (mode) => document.documentElement.classList.contains(mode),
      colorScheme,
      { timeout: 5000 },
    );
    if (prompt) {
      await button(page, "Allow").waitFor({ timeout: 7500 });
      await button(page, "Cancel").waitFor({ timeout: 7500 });
    }
    return { page, reference, failures, viewport, current: "home", colorScheme, deliver, mirror };
  } catch (error) {
    await page.close();
    throw error;
  }
}

async function openReviewShortcut(page) {
  const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
  await page.keyboard.press(mac ? "Meta+Shift+g" : "Control+Shift+g");
}

async function openEditor(page, reference, compact, scene) {
  // Enter through the actual project command, then use the same file row
  // and maximize control as a user. No application file state is injected.
  if (reference) {
    const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
    await page.keyboard.press(mac ? "Meta+Shift+p" : "Control+Shift+p");
    const query = page
      .getByRole("combobox", { name: "Search" })
      .or(page.getByRole("textbox", { name: "Search" }))
      .filter({ visible: true })
      .first();
    await query.fill("Open Files", { timeout: 7000 });
    await page
      .getByRole("option", { name: /Open Files/u })
      .first()
      .click({ timeout: 7000 });
    const row = page
      .locator(".poracode-project-tree-row")
      .filter({ hasText: "hello.txt", visible: true })
      .first();
    await row.waitFor({ timeout: 7000 });
    if (!compact && scene === "editor") {
      const expand = page.locator('button[title="Maximize"]').filter({ visible: true }).first();
      await expand.click({ timeout: 7000 });
      await button(page, "Return to app").waitFor({ timeout: 7000 });
    }
    await row.click({ timeout: 7000 });
  } else {
    if (compact) {
      await press(page, button(page, "Thread actions"));
      await press(page, button(page, "Git"));
    } else await openReviewShortcut(page);
    const tab = compact
      ? page.getByRole("tab", { name: "Files", exact: true })
      : button(page, "Files");
    await press(page, tab);
    await press(page, button(page, "hello.txt"));
  }
  if (!reference && !compact && scene === "editor") {
    const expand = button(page, "Open fullscreen");
    await press(page, expand);
    await expand.waitFor({ state: "hidden", timeout: 7000 });
  }
  await readyEditor(page, reference, scene === "editor-inline" && !compact ? "files" : null);
}

async function fromReview(page, reference, compact, row) {
  const edit = button(page, "Open in editor");
  if (compact) {
    const box = await row.boundingBox();
    assert.ok(box);
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
      });
      await edit.waitFor({ timeout: 3000 });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } finally {
      await cdp.detach();
    }
  } else if (reference) {
    // Desktop keeps inactive utility tabs mounted. Only the visible Git row
    // owns this menu, even if a Files row has the very same basename.
    await page
      .locator('.poracode-right-panel-tab-layer[aria-hidden="false"] [title="hello.txt"]')
      .first()
      .hover({ timeout: 7000 });
  }
  if (reference) await edit.click({ timeout: 7000 });
  else await press(page, edit);
  await readyEditor(page, reference, compact ? null : "git");
}

async function readyEditor(page, reference, panel = null) {
  // At narrow desktop widths the modal drawer owns the accessible tree.
  // Dock it briefly to verify the retained center document, then resize
  // back and prove the same drawer still owns focus before the screenshot.
  const viewport = page.viewportSize();
  const overlay = !reference && panel && viewport.width < 1370;
  if (overlay) {
    await button(page, "Hide panel").waitFor({ timeout: 7000 });
    await page.setViewportSize({ width: 1440, height: viewport.height });
    await page.waitForFunction(
      () => document.querySelector("#surface canvas").width === 1440 * devicePixelRatio,
    );
  }
  if (reference) {
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll(".monaco-editor .view-lines")).some(
          (node) =>
            node.getBoundingClientRect().height > 0 &&
            node.textContent.replaceAll("\u00a0", " ").includes("fixture data"),
        ),
      null,
      { timeout: 10000 },
    );
  } else {
    const editor = page.getByRole("textbox", { name: "Edit file", exact: true }).first();
    await editor.waitFor({ timeout: 7000 });
    assert.match(await editor.inputValue(), /fixture data/u);
  }
  await button(page, "Save").waitFor({ timeout: 7000 });
  if (panel === "git") {
    await button(page, "Close editor").waitFor({ timeout: 7000 });
    assert.equal(await page.getByRole("textbox", { name: "Search files", exact: true }).count(), 0);
  }
  if (overlay) {
    await page.setViewportSize(viewport);
    await page.waitForFunction(
      (width) => document.querySelector("#surface canvas").width === width * devicePixelRatio,
      viewport.width,
    );
    await page
      .getByRole("textbox", { name: "Edit file", exact: true })
      .waitFor({ state: "hidden", timeout: 7000 });
    await button(page, "Hide panel").waitFor({ timeout: 7000 });
    if (panel === "files")
      await page
        .getByRole("textbox", { name: "Search files", exact: true })
        .waitFor({ timeout: 7000 });
    else await button(page, "Stage all").waitFor({ timeout: 7000 });
  }
}

// Pause and select the same real shortcut on both implementations. The
// underlying visit is random, and can never be made deterministic by
// seeding just the project database.
async function newsTip(page) {
  const region = page.getByRole("region", { name: "News", exact: true });
  await region.waitFor({ state: "attached", timeout: 7000 });
  // The host can render other carousels and unrelated Next buttons.
  // Wait for this news slot to advance, not a changing counter or clock.
  const item = region.locator("[data-news-item]");
  const react = (await item.count()) !== 0;
  const control = (label) => button(react ? region : page, label);
  const pause = control("Pause news");
  if (await pause.count()) {
    await pause.focus();
    await page.keyboard.press("Enter");
    await control("Resume news").waitFor({ state: "attached", timeout: 3500 });
  }
  for (let i = 0; i < 96; i++) {
    const current = await region.textContent();
    if (current.includes("Run any command from the command palette")) {
      await page.evaluate(() => document.activeElement?.blur());
      return;
    }
    const slot = react ? await item.getAttribute("data-news-slot") : null;
    await control("Next").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      ([value, previous]) => {
        const news = document.querySelector('[aria-roledescription="carousel"][aria-label="News"]');
        if (!news) return false;
        if (!previous) return news.textContent !== value;
        const next = news.querySelector("[data-news-slot]")?.getAttribute("data-news-slot");
        return !!next && next !== previous;
      },
      [current, slot],
      { timeout: 3500 },
    );
  }
  throw Error("The shared palette tip did not appear in the live visit");
}

async function browserCapture(client, dir, scene, resized = false) {
  const { page, viewport, reference } = client;
  const compact = viewport.width < 768;
  if (resized) {
    assert.equal(client.current, scene);
    await page.waitForFunction(
      ({ width, height }) =>
        innerWidth === width &&
        innerHeight === height &&
        document.documentElement.hasAttribute("data-compact-layout") === width < 768,
      viewport,
    );
    return photograph(client, dir, scene);
  }
  const select = async (name) => {
    const target = button(page, name);
    if (reference) await target.click({ timeout: 7000 });
    else await press(page, target);
  };
  if (settingsScene(client.current) && !settingsScene(scene)) {
    if (compact && client.current !== "settings") await select("Return to app");
    if (compact && desktopIndex(client.current)) await select("Return to app");
    await select("Return to app");
    client.current = "home";
  }
  if (serverMenu(client.current) && !compact) {
    // Desktop menus contain a second popover. Closing its child restores
    // the parent. A compact sheet only has one dismissal level.
    await page.keyboard.press("Escape");
    await (
      reference ? referenceThread(page, "Manage MCP servers") : button(page, "Manage MCP servers")
    ).waitFor({ state: "hidden", timeout: 7000 });
  }
  if (client.current === "workflow" || addMenu(client.current)) {
    await page.keyboard.press("Escape");
    if (addMenu(client.current)) {
      if (reference && compact) {
        const dismiss = button(page, "Dismiss");
        if (await dismiss.isVisible()) await dismiss.evaluate((node) => node.click());
        await page
          .getByRole("dialog", { name: "Add to composer", exact: true })
          .waitFor({ state: "hidden", timeout: 7000 });
      }
      await (reference ? referenceThread(page, "File") : button(page, "File Attach")).waitFor({
        state: "hidden",
        timeout: 7000,
      });
    }
  }
  if (buttons[client.current]) {
    await page.keyboard.press("Escape");
    if (reference) {
      const dismiss = button(page, "Dismiss");
      if (await dismiss.isVisible()) await dismiss.evaluate((node) => node.click());
    }
    await page.waitForTimeout(250);
  }
  if (client.current === "diff-comment") await closeReviewNote(page, reference);
  if (gitPane(client.current) && !gitPane(scene)) {
    const back = compact ? "Return to app" : "Hide panel";
    await select(back);
    if (!compact) await button(page, back).waitFor({ state: "hidden", timeout: 7000 });
  }
  if (portScene(scene)) {
    await showPairedPorts(client, scene, select, referenceThread, press);
  } else if (pullRequestScene(scene)) {
    if (compact) await select("More");
    if (reference) await referenceThread(page, "Pull requests").click({ timeout: 7000 });
    else await select("Pull requests");
    await readyPullRequests(page, compact, viewport.width, reference, scene);
  } else if (scene === "automations") {
    if (compact) await select("More");
    if (reference) await referenceThread(page, "Automations").click({ timeout: 7000 });
    else await select("Automations");
    await readyAutomations(page, reference);
  } else if (projectScene(scene)) {
    // Home has no active project in React. Open the same seeded project
    // through its thread on both clients before invoking its commands.
    const loaded = page.waitForResponse(
      (r) => new URL(r.url()).pathname.endsWith("/history") && r.ok(),
      { timeout: 12000 },
    );
    const row = reference ? referenceThread(page) : button(page, "Fork smoke source");
    await Promise.all([reference ? row.click({ timeout: 7000 }) : press(page, row), loaded]);
    const platform = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
    await page.keyboard.press(platform ? "Meta+Shift+p" : "Control+Shift+p");
    if (reference) {
      const field = page
        .getByRole("combobox", { name: "Search" })
        .or(page.getByRole("textbox", { name: "Search" }))
        .filter({ visible: true })
        .first();
      await field.fill("Open Project Settings", { timeout: 7000 });
      await page
        .getByRole("option", { name: /Open Project Settings/u })
        .first()
        .click({ timeout: 7000 });
    } else await select("Open Project Settings");
    if (scene === "project-skills") {
      if (reference) await referenceThread(page, "Skills").click({ timeout: 7000 });
      else await select("Skills");
      await button(page, "Skills location").waitFor({ timeout: 7000 });
    } else if (scene === "project-memory") {
      if (reference) await referenceThread(page, "Memory").click({ timeout: 7000 });
      else await select("Memory");
      await button(page, "Manage memories").waitFor({ timeout: 7000 });
    } else if (scene === "project-search") {
      if (reference) {
        const panel = compact
          ? page
          : page
              .locator("[data-overlay-surface]")
              .filter({ has: page.getByText("Worktrees", { exact: true }) })
              .last();
        await referenceThread(panel, "Search").click({ timeout: 7000 });
      } else await select("Search");
      await page
        .getByRole("switch", { name: "Use ignore files", exact: true })
        .first()
        .waitFor({ timeout: 7000 });
    } else if (scene === "project-mcp") {
      if (reference) await referenceThread(page, "MCP Servers").click({ timeout: 7000 });
      else await select("MCP Servers");
      await button(page, "Edit Documents").waitFor({ timeout: 7000 });
    } else if (compact) {
      await referenceThread(page, "General").waitFor({ timeout: 7000 });
      await referenceThread(page, "Worktrees").waitFor({ timeout: 7000 });
    } else {
      await (
        reference ? referenceThread(page, "Project icon") : button(page, "Change project icon")
      ).waitFor({ timeout: 7000 });
    }
  } else if (scene === "gh-actions") {
    if (compact) await select("More");
    const destination = reference
      ? referenceThread(page, "GitHub Actions")
      : button(page, "GitHub Actions");
    if (reference) await destination.click({ timeout: 7000 });
    else await press(page, destination);
    await readyActions(page, reference, compact);
  } else if (settingsScene(scene)) {
    if (!settingsScene(client.current)) {
      if (onThread(client.current) && compact) await select("Return to app");
      if (compact && (await button(page, "Launch thread").isVisible())) {
        await page.mouse.click(viewport.width / 2, 80);
        await button(page, "Launch thread").waitFor({ state: "hidden", timeout: 7000 });
      }
      if (compact) await select("More");
      if (reference) await referenceThread(page, "Settings").click({ timeout: 7000 });
      else await select("Settings");
    } else if (compact && client.current !== scene && client.current !== "settings") {
      await select("Return to app");
    }
    if (compact && desktopIndex(scene) && !desktopIndex(client.current)) {
      if (reference) await referenceThread(page, "Desktop Settings").click({ timeout: 7000 });
      else await select("Desktop Settings Agents, skills, MCP, plugins, usage, and more");
    } else if (compact && !desktopIndex(scene) && desktopIndex(client.current))
      await select("Return to app");
    const { label, hint, control } = settingsTarget(scene);
    const destination = reference
      ? settingsDestination(page, label, compact)
      : button(page, compact && hint ? [label, hint].join(" ") : label);
    if (!reference) await reachSettingsDestination(page, destination, viewport);
    await destination.waitFor({ timeout: 7000 });
    if (!compact || scene !== "settings") {
      if (reference) await destination.click({ timeout: 7000 });
      else await press(page, destination);
      if (profileScene(scene)) await waitProfile(page, scene, reference);
      else if (scene === "settings-memory")
        await page
          .getByRole("switch", { name: "Use memory", exact: true })
          .first()
          .waitFor({ timeout: 7000 });
      else if (reference && scene === "settings-mcp")
        await page
          .getByRole("textbox", { name: "Search MCP servers", exact: true })
          .first()
          .waitFor({ timeout: 7000 });
      else {
        const body = reference
          ? page.locator('[data-settings-scroll-area="true"]').first()
          : page
              .getByRole(settingsTarget(scene).role || "button", { name: control, exact: true })
              .first();
        await body.waitFor({ timeout: 7000 });
      }
    }
  } else if (onThread(scene)) {
    if (compact && client.current === "thread-open" && scene !== "thread-open") {
      await page.mouse.click(viewport.width / 2, 80);
      await button(page, "Collapse composer").waitFor({ state: "hidden", timeout: 7000 });
    }
    if (!onThread(client.current) || threadName(client.current) !== threadName(scene)) {
      if (onThread(client.current) && compact) await select("Return to app");
      if (await button(page, "Collapse composer").isVisible()) await select("Collapse composer");
      const row = reference
        ? referenceThread(page, threadName(scene))
        : button(page, threadName(scene));
      const loaded = page.waitForResponse(
        (r) => new URL(r.url()).pathname.endsWith("/history") && r.ok(),
        { timeout: 12000 },
      );
      await Promise.all([reference ? row.click() : press(page, row), loaded]);
    }
    if (editorScene(scene) && !gitPane(scene)) await openEditor(page, reference, compact, scene);
    if (compact && scene === "thread-open") {
      await press(page, button(page, "Send a message..."));
      await button(page, "Collapse composer").waitFor({ timeout: 7000 });
      if (!reference) {
        await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA", null, {
          timeout: 3500,
        });
        await button(page, "Send message").waitFor({ timeout: 7000 });
      }
    }
    if (gitPane(scene)) {
      if (!gitPane(client.current)) {
        if (reference && (compact || !(await button(page, "Git").isVisible())))
          await page
            .getByRole("button", { name: /^Review changes/u })
            .first()
            .click({ timeout: 7000 });
        else {
          if (compact && !reference) await select("Thread actions");
          if (compact || reference) await select("Git");
          else await openReviewShortcut(page);
        }
      }
      const change = reference
        ? page.getByText("hello.txt", { exact: true }).first()
        : button(page, "hello.txt");
      await change.waitFor({ timeout: 8000 });
      const expanded = await page.evaluate(() =>
        document.body.textContent.includes("Use the worktree selected in the draft."),
      );
      if (openPatch(scene) !== expanded) {
        if (reference) await change.click({ timeout: 7000 });
        else await press(page, change);
      }
      await page.waitForFunction(
        (wanted) =>
          document.body.textContent.includes("Use the worktree selected in the draft.") === wanted,
        openPatch(scene),
        { timeout: 7000 },
      );
      if (scene === "diff-comment") await addReviewNote(page, reference);
      if (scene === "editor-git") await fromReview(page, reference, compact, change);
    }
  } else {
    if (onThread(client.current) && compact) await select("Return to app");
    if (!(await button(page, "Launch thread").isVisible())) await select("New thread");
    if (!reference) await button(page, "Effort and context").waitFor({ timeout: 7000 });
    if (buttons[scene]) {
      await select(buttons[scene][0]);
      if (scene === "model-picker")
        await page
          .getByPlaceholder(/Search models/u)
          .first()
          .waitFor({ timeout: 7000 });
    }
  }
  if (scene === "workflow") await openWorkflow(page, reference);
  if (scene === "terminal-panel") {
    // Bypass the transient tools menu on desktop Wasm. Its exit animation
    // can still make the terminal tree inert during IntersectionObserver.
    if (!reference && !compact) await page.keyboard.press("Control+Backquote");
    else await openThreadTool(page, reference, compact, "Terminal", "Open terminal");
    await waitTerminalPanel(page, compact);
  }
  if (scene === "thread-docks") {
    await openThreadTool(page, reference, compact, "Thread info");
    await waitThreadInfo(page, reference);
  }
  if (scene === "prompt-rail") {
    await waitPromptRail(page, reference, viewport.width >= 1358);
  }
  if (rich(scene)) {
    if (reference)
      await page
        .getByText("Check the draft handling.", { exact: true })
        .filter({ visible: true })
        .first()
        .waitFor({ timeout: 7500 });
    else {
      await page.waitForFunction(
        () =>
          document
            .querySelector(".semantic-text")
            ?.textContent?.includes("Check the draft handling."),
        null,
        { timeout: 7500 },
      );
      const summary = page.getByRole("button", { name: /1 view.+1 edit.+1 MCP/ }).first();
      await summary.waitFor({ timeout: 7500 });
      await press(page, summary);
      await page
        .getByRole("button", { name: /src\/App\.tsx/ })
        .first()
        .waitFor({ timeout: 7500 });
      await press(page, summary);
      await page
        .getByRole("button", { name: /src\/App\.tsx/ })
        .first()
        .waitFor({ state: "hidden", timeout: 7500 });
    }
  }
  if (addMenu(scene)) {
    await select("Add attachment or capability");
    const fileAction = reference ? referenceThread(page, "File") : button(page, "File Attach");
    await fileAction.waitFor({ timeout: 7000 });
    if (serverMenu(scene)) await openServers(page, reference, scene);
  }
  if (requestScene(scene)) {
    // Reuse the two connected clients per device size. Never burn a
    // fresh grant for each question on the same live conversation.
    if (requestScene(client.current)) {
      if (client.current === "request-review") await page.keyboard.press("Escape");
      client.deliver(resolveEvent(requestEvent(client.current)));
      const previous =
        client.current === "request-approval"
          ? "Allow once"
          : client.current === "request-questions" || client.current === "request-form"
            ? "Decline"
            : "Review plan";
      await button(page, previous).waitFor({ state: "hidden", timeout: 7000 });
    }
    client.deliver(requestEvent(scene));
    await promptReady(
      page,
      scene,
      reference ? (_page, target) => target.click({ timeout: 7000 }) : press,
    );
  }
  // All three real visits should compare the same carousel item. Desktop
  // Electron retains this row even at phone width, unlike the compact PWA.
  if ((scene === "news-line" || scene === "draft") && !compact) await newsTip(page);
  client.current = scene;
  return photograph(client, dir, scene);
}

async function photograph(client, dir, scene) {
  const { page, viewport, failures, reference } = client;
  const file = join(dir, reference ? "react.png" : "wasm.png");
  // Avoid brushing top-right thread-tools hover launcher on narrow desktop panes.
  await page.mouse.move(
    scene === "terminal-panel" ? Math.round(viewport.width / 2) : viewport.width - 2,
    2,
  );
  await page.waitForTimeout(330);
  assert.deepEqual(failures, []);
  assert.equal(new URL(page.url()).hash, "");
  assert.ok(
    await page.evaluate(
      (mode) => document.documentElement.classList.contains(mode),
      client.colorScheme,
    ),
  );
  if (reference) await settleReference(page);
  await page.screenshot({ path: file });
  await captureControls(page, file, reference);
  if (scene === "terminal-panel" && !reference) {
    const controls = JSON.parse(await readFile(file.replace(/\.png$/u, ".json"), "utf8"));
    assert.ok(
      controls.some((c) => c.label === (viewport.width < 768 ? "Close" : "Close tab")),
      "Lost terminal accessibility tree during capture",
    );
  }
  const hints = reference ? await captureLayout(page) : null;
  if (!reference && scene === "tools") {
    const lines = button(page, "Wrap lines");
    await lines.waitFor({ timeout: 4000 });
    assert.equal(await lines.getAttribute("aria-pressed"), "false");
    await press(page, lines);
    assert.equal(await lines.getAttribute("aria-pressed"), "true");
    await press(page, lines);
    assert.equal(await lines.getAttribute("aria-pressed"), "false");
    await press(page, button(page, "Copy code"));
    await page.waitForFunction(() => window.capturedCopies?.length > 0, null, { timeout: 3500 });
    assert.deepEqual(await page.evaluate(() => window.capturedCopies), [
      "const draft = drafts.get(threadId)",
    ]);
  }
  return { file, scene, hints, label: reference ? "React PWA" : "Blood Wasm" };
}

async function waitProfile(page, scene, reference) {
  await page
    .getByRole("button", { name: "Edit", exact: true, disabled: false })
    .first()
    .waitFor({ timeout: 7000 });
  if (scene === "settings-profile-costs") {
    const costs = page.getByRole("tab", { name: "Costs", exact: true }).first();
    if (reference) await costs.click({ timeout: 7000 });
    else await press(page, costs);
  }
}

async function openServers(page, reference, scene) {
  if (reference) {
    const action = page
      .getByRole("menuitem", { name: /^MCP Servers/u })
      .or(page.getByRole("button", { name: /^MCP Servers/u }))
      .filter({ visible: true })
      .first();
    await action.waitFor({ timeout: 7000 });
    await action.click({ timeout: 7000 });
    await referenceThread(page, "Manage MCP servers").waitFor({ timeout: 7000 });
  } else {
    await press(page, button(page, "MCP Servers"));
    await button(page, "Manage MCP servers").waitFor({ timeout: 7000 });
  }
  if (scene === "draft-servers") {
    for (const name of ["Documents", "Issues"]) {
      const target = reference
        ? referenceThread(page, name)
        : page.getByRole(page.viewportSize().width < 768 ? "button" : "switch", {
            name,
            exact: true,
          });
      await target.waitFor({ timeout: 7000 });
    }
  }
}

async function openWorkflow(page, reference) {
  const row = reference
    ? page.getByRole("button", { name: /^Open subagent: Workflow/ }).first()
    : page.locator('button[aria-label="Workflow: Check the draft"]').first();
  await row.waitFor({ timeout: 7500 });
  if (reference) await row.evaluate((el) => el.click());
  else await press(page, row);
  if (reference)
    await page
      .getByText("Builder", { exact: true })
      .filter({ visible: true })
      .first()
      .waitFor({ timeout: 7500 });
  else await button(page, "Builder").waitFor({ timeout: 7500 });
}

async function openThreadTool(page, reference, compact, label, compactLabel = null) {
  if (compact) {
    assert.ok(compactLabel, `${label} has no compact header action`);
    const actions = button(page, "Thread actions");
    if (reference) await actions.click({ timeout: 7000 });
    else await press(page, actions);
    const entry = button(page, compactLabel);
    if (reference) await entry.click({ timeout: 7000 });
    else await press(page, entry);
    return;
  }
  const rail = button(page, label);
  const launcher = button(page, "Show thread tools");
  await rail.or(launcher).first().waitFor({ timeout: 7000 });
  if (await rail.isVisible()) {
    if (reference) await rail.click({ timeout: 7000 });
    else await press(page, rail);
    return;
  }
  if (reference) await launcher.click({ timeout: 7000 });
  else await press(page, launcher);
  const item = page
    .getByRole("menuitem", { name: label, exact: true })
    .or(button(page, label))
    .filter({ visible: true })
    .first();
  if (reference) await item.click({ timeout: 7000 });
  else await press(page, item);
}

async function waitTerminalPanel(page, compact) {
  await button(page, compact ? "Close" : "Close tab").waitFor({ timeout: 7000 });
}

async function waitThreadInfo(page, reference) {
  const toggle = page.getByRole("button", { name: /^(?:Collapse|Expand) thread info$/u });
  const marker = reference
    ? page.getByRole("region", { name: "Thread info", exact: true }).or(toggle)
    : toggle;
  await marker.filter({ visible: true }).first().waitFor({ timeout: 7000 });
}

async function waitPromptRail(page, reference, expectRail) {
  if (reference)
    await page
      .getByText("Check the draft state.", { exact: true })
      .filter({ visible: true })
      .first()
      .waitFor({ timeout: 7500 });
  else
    await page.waitForFunction(
      () =>
        document.querySelector(".semantic-text")?.textContent?.includes("Check the draft state."),
      null,
      { timeout: 7500 },
    );
  if (expectRail) {
    const marker = reference
      ? page
          .getByLabel("Prompt navigation", { exact: true })
          .or(page.getByRole("toolbar", { name: "Prompt navigation", exact: true }))
          .or(page.getByRole("navigation", { name: "Prompt navigation", exact: true }))
      : button(page, "Scroll to prompt: Check the draft state.");
    await marker.first().waitFor({ state: "attached", timeout: 7500 });
  }
}

async function readyPullRequests(page, compact, width, reference, scene) {
  const marker = compact ? "Filter and sort" : width < 890 ? "Return to app" : "Sort pull requests";
  await button(page, marker).waitFor({ timeout: 7000 });
  await referenceThread(page, "Loading pull requests").waitFor({ state: "hidden", timeout: 7000 });
  if (!reviewScenes.includes(scene)) return;
  const entry = reference
    ? page.getByRole("button", { name: /Keep garden notes with the project/u }).first()
    : button(page, "#7 Keep garden notes with the project");
  if (reference) await entry.click({ timeout: 7000 });
  else await press(page, entry);
  const markerText = async (text) => {
    if (reference)
      await page.getByText(text).filter({ visible: true }).first().waitFor({ timeout: 7000 });
    else
      await page.waitForFunction(
        (value) => document.querySelector(".semantic-text")?.textContent?.includes(value),
        text,
        { timeout: 7000 },
      );
  };
  await markerText("Please keep the current wording.");
  if (!reference)
    await page.waitForFunction(
      () => !document.querySelector(".semantic-text")?.textContent?.includes("Loading…"),
      null,
      { timeout: 7000 },
    );
  if (scene === "pr-summary") return;
  const timeline = scene === "pr-timeline";
  const label = timeline ? "Timeline" : "Changes";
  if (reference)
    await page
      .getByRole("tablist", { name: "Pull request sections" })
      .getByRole("tab", { name: new RegExp("^" + label, "u") })
      .click({ timeout: 7000 });
  else await press(page, page.getByRole("tab", { name: label }));
  if (timeline) await button(page, "Change order").waitFor({ timeout: 7000 });
  await markerText(timeline ? "Please keep the current wording." : "Project notes");
}

async function readyAutomations(page, reference) {
  const marker = reference
    ? referenceThread(page, "Put an agent on a schedule")
    : button(page, "New automation");
  await marker.waitFor({ timeout: 7000 });
  await referenceThread(page, "Loading automations").waitFor({ state: "hidden", timeout: 7000 });
}

async function readyActions(page, reference, compact) {
  // A host without a source remote may return an error. Accept a mounted
  // error or empty state, but never a still-loading or unrelated home view.
  const label = compact ? "Return to app" : "Refresh workflows";
  const loaded = reference
    ? page
        .getByText(
          /^(?:No active workflows (?:found|in this repository)|Could not load workflows|Add a project to use GitHub Actions)\.$/u,
        )
        .or(page.getByRole("navigation", { name: "Workflows" }))
        .or(page.getByRole("button", { name: label, exact: true }))
    : button(page, label);
  await loaded.filter({ visible: true }).first().waitFor({ timeout: 7000 });
  await page
    .getByRole("status", { name: "Loading workflows" })
    .first()
    .waitFor({ state: "hidden", timeout: 7000 });
  if (!reference && compact) await button(page, "Project").waitFor({ timeout: 7000 });
}

// A previous narrow capture may leave the desktop rail collapsed. Restore
// the application header through its own control before measuring an action.
async function showProjectHeader(page) {
  const expand = button(page, "Show sidebar");
  const filter = button(page, "Filter by project");
  await expand.or(filter).first().waitFor({ timeout: 7000 });
  if (await expand.isVisible()) await expand.click({ timeout: 7000 });
  await filter.waitFor({ timeout: 7000 });
  await button(page, "Add project").waitFor({ timeout: 7000 });
}

async function addProjectMenu(page, reference) {
  const trigger = button(page, reference ? "Add project" : "Add Project");
  if (reference) {
    await showProjectHeader(page);
    await trigger.click({ timeout: 7000 });
  } else {
    await trigger.focus({ timeout: 7000 });
    await page.keyboard.press("Enter");
  }
  await page
    .getByRole("menuitem", { name: "Add remote connection", exact: true })
    .first()
    .waitFor({ timeout: 7000 });
}

async function openCreation(page, scene) {
  if (scene === "project-add") return addProjectMenu(page, true);
  // One display-only on-device folder preference keeps workstation paths
  // out of the evidence. Neither reference dialog is submitted.
  await page.evaluate((clone) => {
    const { sharedSettings, panel } = window.__poracodeDev.stores;
    sharedSettings.getState().setLastUsedProjectDir("native", "/projects");
    if (clone) panel.getState().openCloneProjectModal();
    else panel.getState().openCreateProjectModal();
  }, scene === "project-clone");
  const clone = scene === "project-clone";
  if (clone) {
    const tab = page.getByRole("tab", { name: "Clone URL", exact: true });
    await tab.waitFor({ timeout: 7000 });
    if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click({ timeout: 7000 });
  }
  await page
    .getByRole("textbox", { name: clone ? "Repository URL" : "Project name", exact: true })
    .waitFor({ timeout: 7000 });
  await button(page, "Browse for parent folder")
    .getByText("projects", { exact: false })
    .first()
    .waitFor({ timeout: 7000 });
}

async function referenceCapture(dir, viewport, mode, scene) {
  const cdp = await electron.context().newCDPSession(electron);
  try {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      ...viewport,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await electron.evaluate(
      (theme) => window.__poracodeDev.stores.sharedSettings.getState().setThemeMode(theme),
      mode,
    );
    await electron.waitForFunction(
      (theme) => document.documentElement.classList.contains("dark") === (theme === "dark"),
      mode,
    );
    await electron.keyboard.press("Escape");
    const launch = button(electron, "Launch thread");
    const hidePanel = button(electron, "Hide panel");
    if (!gitPane(scene) && (await hidePanel.isVisible())) {
      await hidePanel.click({ timeout: 7000 });
      await hidePanel.waitFor({ state: "hidden", timeout: 7000 });
    }
    if (pullRequestScene(scene)) {
      await electron.evaluate(() =>
        window.__poracodeDev.stores.panel.getState().openPullRequestsOverlay(),
      );
      await readyPullRequests(electron, false, viewport.width, true, scene);
    } else if (scene === "automations") {
      await electron.evaluate(() => window.__poracodeDev.stores.app.getState().openSchedules());
      await readyAutomations(electron, true);
    } else if (projectScene(scene)) {
      await electron.evaluate(
        (section) =>
          window.__poracodeDev.stores.panel
            .getState()
            .openProjectSettings("smoke-project", section),
        scene === "project-search"
          ? "search"
          : scene === "project-mcp"
            ? "mcp"
            : scene === "project-memory"
              ? "memory"
              : scene === "project-skills"
                ? "skills"
                : "general",
      );
      if (scene === "project-skills")
        await button(electron, "Skills location").waitFor({ timeout: 7000 });
      else if (scene === "project-memory")
        await button(electron, "Manage memories").waitFor({ timeout: 7000 });
      else if (scene === "project-search")
        await electron
          .getByRole("switch", { name: "Use ignore files", exact: true })
          .first()
          .waitFor({ timeout: 7000 });
      else if (scene === "project-mcp")
        await button(electron, "Edit Documents").waitFor({ timeout: 7000 });
      else await referenceThread(electron, "Project icon").waitFor({ timeout: 7000 });
    } else if (scene === "gh-actions") {
      await electron.evaluate(() => {
        const { app } = window.__poracodeDev.stores;
        app.getState().openGitHubActions("smoke-project");
      });
      await readyActions(electron, true, false);
    } else if (settingsScene(scene)) {
      await electron.evaluate(
        (section) => window.__poracodeDev.stores.panel.getState().openSettingsSection(section),
        settingsTarget(scene).id,
      );
      await electron
        .locator('[data-settings-scroll-area="true"]')
        .first()
        .waitFor({ timeout: 7000 });
      if (profileScene(scene)) await waitProfile(electron, scene, true);
      if (scene === "settings-skills")
        await button(electron, "Skills location").waitFor({ timeout: 7000 });
      if (scene === "settings-memory")
        await button(electron, "Manage memories").waitFor({ timeout: 7000 });
      if (scene === "settings-mcp" || scene === "settings-mcp-import")
        await button(electron, "Crossagent routing and ranking").waitFor({ timeout: 7000 });
      if (scene === "settings-mcp-import") {
        await button(electron, "Import MCP servers").click({ timeout: 7000 });
        const refresh = button(electron, "Refresh MCP server sources");
        await refresh.waitFor({ timeout: 7000 });
        await electron
          .getByRole("checkbox", { name: "Select all MCP servers", exact: true })
          .waitFor({ state: "attached", timeout: 7000 });
      }
      if (scene === "settings-profile-share") {
        await button(electron, "Share").click({ timeout: 7000 });
        await button(electron, "Copy image").waitFor({ timeout: 7000 });
      }
    } else if (onThread(scene)) {
      await electron.evaluate(async (name) => {
        const navigation = await window.__poracodeDev.loadThreadNavigation();
        const thread = window.__poracodeDev.stores.app
          .getState()
          .threads.find((t) => t.title === name);
        await navigation.openThread(thread.id);
      }, threadName(scene));
      await launch.waitFor({ state: "detached", timeout: 7000 });
      if (editorScene(scene) && !gitPane(scene)) await openEditor(electron, true, false, scene);
      if (scene === "workflow") await openWorkflow(electron, true);
      if (scene === "terminal-panel") {
        await openThreadTool(electron, true, false, "Terminal", "Open terminal");
        await waitTerminalPanel(electron, false);
      }
      if (scene === "thread-docks") {
        await openThreadTool(electron, true, false, "Thread info");
        await waitThreadInfo(electron, true);
      }
      if (scene === "prompt-rail") {
        await waitPromptRail(electron, true, viewport.width >= 1358);
      }
      if (portScene(scene)) await showDesktopPorts(electron, scene);
      if (addMenu(scene)) {
        await button(electron, "Add attachment or capability").click({ timeout: 7000 });
        await referenceThread(electron, "File").waitFor({ timeout: 7000 });
        if (serverMenu(scene)) await openServers(electron, true, scene);
      }
      if (gitPane(scene)) {
        await electron.evaluate(() => {
          const panel = window.__poracodeDev.stores.panel.getState();
          const item = window.__poracodeDev.stores.app
            .getState()
            .threads.find((t) => t.title === "Fork smoke source");
          panel.setGitReviewContext({ projectId: item.projectId, originComposerId: item.id });
          panel.setGitReviewAsPanel(true);
          panel.setGitOverlayOpen(false);
          panel.setRightPanelTab("git");
          panel.setRightPanelRevealed({ focusKey: item.id, tabs: ["git"] });
        });
        const item = electron
          .locator('.poracode-right-panel-tab-layer[aria-hidden="false"] [title="hello.txt"]')
          .first();
        await item.waitFor({ timeout: 7000 });
        const expanded = await electron.evaluate(() =>
          document.body.textContent.includes("Use the worktree selected in the draft."),
        );
        if (openPatch(scene) !== expanded) await item.evaluate((node) => node.click());
        await electron.waitForFunction(
          (wanted) =>
            document.body.textContent.includes("Use the worktree selected in the draft.") ===
            wanted,
          openPatch(scene),
          { timeout: 7000 },
        );
        if (scene === "diff-comment") await addReviewNote(electron, true);
        if (scene === "editor-git") await fromReview(electron, true, false, item);
      }
    } else {
      if (!(await launch.isVisible()))
        await electron.evaluate(async () => {
          const navigation = await window.__poracodeDev.loadThreadNavigation();
          navigation.openNewThread("smoke-project");
        });
      await launch.waitFor({ timeout: 7000 });
      if (projectCreation(scene)) {
        if (scene !== "project-add" && viewport.width >= 890) await showProjectHeader(electron);
        await openCreation(electron, scene);
      }
      if (buttons[scene]) await button(electron, buttons[scene][0]).click({ timeout: 7000 });
      if (scene === "draft-servers") {
        await button(electron, "Add attachment or capability").click({ timeout: 7000 });
        await openServers(electron, true, scene);
      }
    }
    if (requestScene(scene)) {
      await desktopPrompt(electron, scene);
      await promptReady(electron, scene, (_page, target) => target.click({ timeout: 7000 }));
    }
    if (scene === "news-line" || scene === "draft") await newsTip(electron);
    await electron.mouse.move(viewport.width - 2, 2);
    await electron.evaluate(() => document.fonts.ready.then(() => true));
    await electron.waitForTimeout(360);
    const file = join(dir, "electron.png");
    await settleReference(electron);
    await electron.screenshot({ path: file });
    await captureControls(electron, file, true);
    return { file, scene, hints: await captureLayout(electron), label: "Electron" };
  } finally {
    if (requestScene(scene)) await desktopPrompt(electron, scene, true);
    if (editorScene(scene)) {
      await electron.evaluate(async () => {
        const { files } = await window.__poracodeDev.loadEditorDiagnostics();
        files.useFileEditorStore.getState().clearSession();
      });
    }
    if (pullRequestScene(scene))
      await electron.evaluate(() =>
        window.__poracodeDev.stores.panel.getState().closePullRequestsOverlay(),
      );
    if (scene === "automations")
      await electron.evaluate(() =>
        window.__poracodeDev.stores.panel.getState().closeAutomationsOverlay(),
      );
    if (projectScene(scene))
      await electron.evaluate(() =>
        window.__poracodeDev.stores.panel.getState().closeProjectSettings(),
      );
    if (scene === "gh-actions")
      await electron.evaluate(() => {
        window.__poracodeDev.stores.panel.getState().setGitHubActionsContext(null);
      });
    if (portScene(scene))
      await electron.evaluate(() =>
        window.__poracodeDev.stores.panel.getState().setPortsPanelOpen(false),
      );
    if (scene === "terminal-panel") {
      for (const name of ["Collapse terminal", "Close terminal"]) {
        const close = button(electron, name);
        if (await close.isVisible()) {
          await close.click({ timeout: 7000 });
          await close.waitFor({ state: "hidden", timeout: 7000 });
        }
      }
    }
    if (scene === "thread-docks")
      await electron.evaluate(() =>
        window.__poracodeDev.stores.panel.getState().setThreadDocksPanelOpen(false),
      );
    if (scene === "diff-comment") await closeReviewNote(electron, true);
    if (scene === "settings-mcp-import") {
      const picker = button(electron, "Refresh MCP server sources");
      if (await picker.isVisible()) {
        await electron.keyboard.press("Escape");
        await picker.waitFor({ state: "detached", timeout: 7000 });
      }
    }
    if (scene === "settings-profile-share" && (await button(electron, "Copy image").isVisible())) {
      await electron.keyboard.press("Escape");
      await button(electron, "Copy image").waitFor({ state: "detached", timeout: 7000 });
    }
    if (settingsScene(scene)) {
      await electron.evaluate(() => window.__poracodeDev.stores.panel.getState().closeSettings());
      await electron
        .locator('[data-settings-scroll-area="true"]')
        .first()
        .waitFor({ state: "detached", timeout: 7000 });
    } else {
      if (serverMenu(scene)) await electron.keyboard.press("Escape");
      await electron.keyboard.press("Escape");
      if (scene === "project-add" && viewport.width < 890) {
        const hide = button(electron, "Hide sidebar");
        if (await hide.isVisible()) {
          await hide.focus();
          await electron.keyboard.press("Enter");
          await button(electron, "Show sidebar").waitFor({ timeout: 7000 });
        }
      }
    }
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await cdp.detach();
  }
}

// Opening an inactive fixture makes Electron ask the mock host to reopen
// the runtime. Allow that real owner transition to finish once, before
// native takes its snapshot. Otherwise the "before" and "after" scenes
// compare different statuses, alerts and collapsed-rail membership.
async function settleSeededConversations(selected) {
  const names = new Set(
    selected.filter((item) => onThread(item) && item !== "workflow").map(threadName),
  );
  for (const name of names) {
    const id = await electron.evaluate(async (title) => {
      const dev = window.__poracodeDev;
      const row = dev.stores.app.getState().threads.find((entry) => entry.title === title);
      if (
        !row ||
        row.projectId !== "smoke-project" ||
        !["smoke-fork-source", "sample-tools", "sample-prompts"].includes(row.id)
      )
        return "";
      const navigation = await dev.loadThreadNavigation();
      await navigation.openThread(row.id);
      return row.id;
    }, name);
    assert.ok(id, "Only the isolated mock conversation may be prepared");
    await electron.waitForFunction(
      (key) => {
        const row = window.__poracodeDev.stores.app
          .getState()
          .threads.find((item) => item.id === key);
        return row && !["inactive", "launching"].includes(row.status);
      },
      id,
      { timeout: 7000 },
    );
  }
  if (names.size) {
    await electron.evaluate(async () => {
      const navigation = await window.__poracodeDev.loadThreadNavigation();
      await navigation.openNewThread("smoke-project");
    });
    await settleReference(electron);
  }
}

async function main() {
  profile = await mkdtemp(join(session.root, "visual-guest-"));
  const prior = await electron.evaluate(
    () => window.__poracodeDev.stores.sharedSettings.getState().themeMode,
  );
  const priorFolders = await electron.evaluate(
    () => window.__poracodeDev.stores.sharedSettings.getState().lastUsedProjectDirs,
  );
  const thread = await electron.evaluate(
    () =>
      window.__poracodeDev.stores.app
        .getState()
        .threads.find((t) => t.title === "Fork smoke source")?.id,
  );
  assert.ok(thread, "The seeded mock thread is required");
  const hello = join(session.root, "project", "hello.txt");
  const original = await readFile(hello, "utf8");
  const marker = "Use the worktree selected in the draft.";
  const seed = scenes.split(",").some(gitPane) && !original.includes(marker);
  assert.equal(await realpath(hello), hello);
  if (process.env.PORACODE_VISUAL_DEEP === "1") {
    try {
      return await deepScenes({
        page: electron,
        readyPullRequests,
        newsTip,
        referenceThread,
        link,
        pair,
        profile,
        scenes,
        themes,
        dimensions,
        root,
      });
    } finally {
      await electron.evaluate(
        (theme) => window.__poracodeDev.stores.sharedSettings.getState().setThemeMode(theme),
        prior,
      );
    }
  }
  const browser = await chromium.launch();
  try {
    if (seed) await writeFile(hello, original + "\n" + marker + "\n");
    if (scenes === "browser-integration") {
      assert.equal(process.env.PORACODE_BLOOD_VERIFY_BROWSER, "1");
      const client = await pair(() =>
        browserClient(browser, { width: 1440, height: 900 }, "dark", false),
      );
      try {
        await verifyBrowserMirror(client, press);
      } finally {
        await client.page.close();
      }
      return;
    }
    const requested = scenes.split(",");
    const creation = requested.filter(projectCreation);
    const selected = requested.filter(
      (scene) => scene !== "notification-prompt" && !projectCreation(scene),
    );
    await settleSeededConversations(selected);
    for (const scene of creation) await nativeCapture("", [scene]);
    if (selected.some(profileScene)) {
      // Only a validated disposable mock owner can receive this synthetic
      // identity. Never render a workstation account in the visual evidence.
      const seeded = await electron.evaluate(async () => {
        const result = await window.poracode.setProfileIdentity({
          name: "Example User",
          handle: "example",
          avatarColor: "oklch(0.62 0.11 245)",
          plan: "Local",
        });
        return result.identity?.name === "Example User";
      });
      assert.equal(seeded, true, "The mock owner must accept the sample identity");
      await nativeCapture("", selected.filter(profileScene));
    }
    for (const scene of selected.filter((item) => hostSections[item]))
      await nativeCapture("", [scene]);
    const regular = selected.filter(
      (x) =>
        !rich(x) &&
        x !== "workflow" &&
        !threadPane(x) &&
        !hostSection(x) &&
        !utilityScenes.includes(x),
    );
    for (const scene of selected.filter((item) => utilityScenes.includes(item)))
      await nativeCapture(projectScene(scene) || editorScene(scene) ? thread : "", [scene]);
    if (selected.includes("workflow")) await nativeCapture("sample-workflow", ["workflow"]);
    for (const scene of selected.filter(threadPane))
      await nativeCapture(scene === "prompt-rail" ? "sample-prompts" : thread, [scene]);
    if (regular.length) await nativeCapture(thread, regular);
    if (selected.some(rich)) {
      const sample = await electron.evaluate(
        () =>
          window.__poracodeDev.stores.app
            .getState()
            .threads.find((t) => t.title === "Workspace review")?.id,
      );
      assert.ok(sample, "Run the seeded visual harness to capture the tools scene");
      await nativeCapture(sample, selected.filter(rich));
    }
    const groups = [
      {
        items: selected.filter(
          (scene) =>
            !requestScene(scene) &&
            !portScene(scene) &&
            !threadPane(scene) &&
            !utilityScenes.includes(scene) &&
            !desktopOnly.has(scene),
        ),
        settings: {},
      },
      { items: selected.filter(portScene), settings: {} },
      { items: selected.filter(requestScene), settings: {} },
      ...selected.filter(threadPane).map((scene) => ({ items: [scene], settings: {} })),
      ...selected
        .filter((scene) => utilityScenes.includes(scene))
        .map((scene) => ({
          items: [scene],
          settings:
            scene === "gh-actions"
              ? {
                  sidebarShortcutOrder: ["pullRequests", "githubActions", "schedules"],
                  sidebarHiddenShortcuts: [],
                }
              : {},
        })),
    ];
    for (const mode of themes.split(",")) {
      for (const scene of creation) {
        for (const size of dimensions.split(",")) {
          const [width, height] = size.split("x").map(Number);
          const viewport = { width, height };
          const dir = join(root, scene, mode, size);
          const captures = [
            await referenceCapture(dir, viewport, mode, scene),
            { label: "Blood Desktop", file: join(dir, "desktop.png") },
          ];
          // Local creation and cloning require the managed desktop. The
          // compact React PWA does not mount SidebarHeaderControls.
          if (scene === "project-add" && width >= 768) {
            for (const reference of [true, false]) {
              const client = await pair(() => browserClient(browser, viewport, mode, reference));
              try {
                const launch = button(client.page, "New thread");
                if (reference) await launch.click({ timeout: 7000 });
                else await press(client.page, launch);
                await button(client.page, "Launch thread").waitFor({ timeout: 7000 });
                await addProjectMenu(client.page, reference);
                captures.push(await photograph(client, dir, scene));
              } finally {
                await client.page.close();
              }
            }
          }
          const title = [scene, mode, size].join(" · ");
          console.log(
            title,
            JSON.stringify(
              await sheet(dir, title, captures, mode, {
                ...viewport,
                centeredDialog: scene !== "project-add",
              }),
            ),
          );
        }
      }
      if (requested.includes("notification-prompt")) {
        const name = "notification-prompt";
        for (const size of dimensions.split(",")) {
          const [width, height] = size.split("x").map(Number);
          const viewport = { width, height };
          const dir = join(root, name, mode, size);
          await mkdir(dir, { recursive: true });
          const captures = [];
          for (const reference of [true, false]) {
            const client = await pair(() =>
              browserClient(browser, viewport, mode, reference, {}, true),
            );
            try {
              captures.push(await photograph(client, dir, name));
            } finally {
              await client.page.close();
            }
          }
          const title = [name, mode, size].join(" · ");
          console.log(
            title,
            JSON.stringify(
              await sheet(dir, title, captures, mode, { ...viewport, centeredDialog: true }),
            ),
          );
        }
      }
      // Share uses the local clipboard and discovery reads desktop-only
      // configuration. The paired browser tests exercise its file picker.
      for (const scene of selected.filter((item) => desktopOnly.has(item))) {
        for (const size of dimensions.split(",")) {
          const [width, height] = size.split("x").map(Number);
          const viewport = {
            width,
            height,
            centeredDialog: scene === "settings-mcp-import" || scene === "settings-profile-share",
          };
          const dir = join(root, scene, mode, size);
          const captures = [
            await referenceCapture(dir, viewport, mode, scene),
            { label: "Blood Desktop", file: join(dir, "desktop.png") },
          ];
          const title = [scene, mode, size].join(" · ");
          console.log(title, JSON.stringify(await sheet(dir, title, captures, mode, viewport)));
        }
      }
      for (const { items, settings } of groups) {
        if (!items.length) continue;
        // A selected page can be resized in place. Keep independent browser
        // sessions for compact vs desktop, theme, and device preferences.
        const resizable =
          items.length === 1 && (settingsScene(items[0]) || utilityScenes.includes(items[0]));
        const views = new Map();
        for (const size of dimensions.split(",")) {
          const [width, height] = size.split("x").map(Number);
          const viewport = { width, height };
          if (items.length === 1 && items[0] === "thread-docks" && width < 768) {
            // Compact headers do not yet expose a Thread info launcher in React PWA or Blood Wasm.
            const scene = items[0];
            const dir = join(root, scene, mode, size);
            await mkdir(dir, { recursive: true });
            const captures = [
              await referenceCapture(dir, viewport, mode, scene),
              { label: "Blood Desktop", file: join(dir, "desktop.png") },
            ];
            const title = [scene, mode, size].join(" · ");
            console.log(
              title,
              JSON.stringify(
                await sheet(dir, title, captures, mode, { ...viewport, rightDrawer: true }),
              ),
            );
            continue;
          }
          const key = resizable ? webScale(width) : size;
          const previous = views.get(key);
          const wasm =
            previous?.wasm ??
            (await pair(() =>
              browserClient(
                browser,
                viewport,
                mode,
                false,
                settings,
                false,
                requestScene(items[0]),
              ),
            ));
          const react =
            previous?.react ??
            (await pair(() =>
              browserClient(browser, viewport, mode, true, settings, false, requestScene(items[0])),
            ));
          if (previous) {
            for (const client of [wasm, react]) {
              await client.page.setViewportSize(viewport);
              client.viewport = viewport;
            }
          }
          for (const scene of items) {
            const dir = join(root, scene, mode, size);
            await mkdir(dir, { recursive: true });
            const captures = [await referenceCapture(dir, viewport, mode, scene)];
            captures.push(await browserCapture(react, dir, scene, !!previous));
            captures.push({ label: "Blood Desktop", file: join(dir, "desktop.png") });
            captures.push(await browserCapture(wasm, dir, scene, !!previous));
            const title = [scene, mode, size].join(" · ");
            const metrics = await sheet(dir, title, captures, mode, {
              ...viewport,
              centeredDialog: scene === "request-review",
              rightDrawer:
                scene === "editor-inline" ||
                gitPane(scene) ||
                portScene(scene) ||
                scene === "thread-docks" ||
                scene === "workflow",
            });
            console.log(title, JSON.stringify(metrics));
          }
          if (
            !items.some((scene) => utilityScenes.includes(scene) || requestScene(scene)) &&
            process.env.PORACODE_BLOOD_VERIFY_FORK === "1" &&
            mode === themes.split(",").at(-1) &&
            size === dimensions.split(",").at(-1)
          ) {
            await verifyFork(wasm.page, press);
          }
          if (resizable) views.set(key, { wasm, react });
          else {
            await react.page.close();
            await wasm.page.close();
          }
        }
        for (const { wasm, react } of views.values()) {
          await react.page.close();
          await wasm.page.close();
        }
      }
    }
    if (process.env.PORACODE_BLOOD_VERIFY_BROWSER === "1") {
      const client = await pair(() =>
        browserClient(browser, { width: 1440, height: 900 }, "dark", false),
      );
      try {
        await verifyBrowserMirror(client, press);
      } finally {
        await client.page.close();
      }
    }
  } finally {
    if (seed) await writeFile(hello, original);
    if (scenes.split(",").some(projectCreation)) {
      await electron.evaluate((lastUsedProjectDirs) => {
        window.__poracodeDev.stores.sharedSettings.setState({ lastUsedProjectDirs });
      }, priorFolders);
    }
    await browser.close();
    await electron.evaluate(
      (theme) => window.__poracodeDev.stores.sharedSettings.getState().setThemeMode(theme),
      prior,
    );
  }
}

try {
  await main();
} catch (error) {
  console.error(
    error.name,
    String(error.message)
      .replace(/(?:wss?|https?):\S+/gu, "[local test URL]")
      .slice(0, 1050),
  );
  process.exitCode = 1;
} finally {
  await electronBrowser.close();
  if (profile) await rm(profile, { recursive: true, force: true });
}
