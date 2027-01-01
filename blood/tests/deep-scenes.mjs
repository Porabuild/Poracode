import { captureLayout, sceneOptions } from "./scene-report.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { repo, isolated } from "./host.mjs";
import { captureControls, settleReference } from "./visual-controls.mjs";
import { inspectCapture } from "./ui-diff.mjs";

const panes = {
  "pr-review-submit": "pr-changes",
  "mcp-editor-narrow": "settings-mcp",
  "mcp-editor-scope": "settings-mcp",
  "mcp-editor-env": "settings-mcp",
  "delete-automation": "automations",
  "delete-mcp": "project-mcp",
};
const triggers = {
  "sidebar-options-hover": "List options",
  "effort-hover": "Effort and context",
  "model-picker-hover": "Select model",
};
const guarded = new Set(["remove-project", "delete-mcp"]);
const readTree = async (path) =>
  JSON.parse(await readFile(path.replace(/\.png$/u, ".json"), "utf8"));
const button = (page, name) =>
  page.getByRole("button", { name, exact: true }).filter({ visible: true }).first();
const middle = (c) => ({ x: c.x + c.w / 2, y: c.y + c.h / 2 });
const timeout = 7000;

async function reference(page, scene, readyPR, thread, newsTip) {
  const click = (name) => button(page, name).click({ timeout });
  if (scene === "pr-review-submit") {
    await page.evaluate(() =>
      window.__poracodeDev.stores.panel.getState().openPullRequestsOverlay(),
    );
    await readyPR();
    await click("Review changes");
    await button(page, "Submit review").waitFor({ timeout });
  } else if (scene === "delete-automation") {
    await page.evaluate(() => window.__poracodeDev.stores.app.getState().openSchedules());
    await page.getByText("Garden notes", { exact: true }).first().click({ timeout });
    await click("Delete automation");
    await page.getByRole("alertdialog").waitFor({ timeout });
  } else if (scene.startsWith("mcp-editor-")) {
    await page.evaluate(() =>
      window.__poracodeDev.stores.panel.getState().openSettingsSection("mcpServers"),
    );
    const trigger = button(page, "Add MCP server");
    await trigger.waitFor({ timeout });
    if (await trigger.evaluate((el) => !!el.closest("[inert]"))) {
      const hide = button(page, "Hide sidebar");
      if (await hide.isVisible()) await hide.click({ timeout });
    }
    await click("Add MCP server");
    if (scene !== "mcp-editor-scope")
      await page.getByText("Environment variables (optional)", { exact: true }).click({ timeout });
    if (scene !== "mcp-editor-env") {
      await click("Scope");
      await page.getByRole("menuitemradio", { name: "Global" }).waitFor({ timeout });
    }
  } else {
    await page.evaluate(async () => {
      const nav = await window.__poracodeDev.loadThreadNavigation();
      nav.openNewThread("smoke-project");
    });
    await button(page, "Launch thread").waitFor({ timeout });
    await newsTip(page);
    if (await button(page, "Show sidebar").isVisible()) await click("Show sidebar");
    if (scene === "sidebar-collapsed") {
      await click("Hide sidebar");
      await button(page, "Show sidebar").waitFor({ timeout });
    } else if (scene.startsWith("cmdk")) {
      // The previous renderer can retain a fading dialog after Escape.
      await page
        .getByPlaceholder(/Search threads, commands/u)
        .waitFor({ state: "detached", timeout });
      await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
      const query = page.getByPlaceholder(/Search threads, commands/u);
      await query.waitFor({ timeout });
      if (scene === "cmdk-query") await query.fill("settings");
      await page.getByRole("option").first().waitFor({ timeout });
    } else if (scene === "thread-context-menu-hover") {
      await thread(page).click({ button: "right", timeout });
    } else if (triggers[scene]) await click(triggers[scene]);
  }
}

async function native(job, events, probe = false) {
  const { scene, profile, pair, link, plans } = job;
  const env = {
    ...isolated(profile),
    VISUAL_DEEP: scene,
    PORACODE_CAPTURE_SET: join(profile, "plans.json"),
  };
  if (panes[scene]) env.PORACODE_CAPTURE_PANE = panes[scene];
  if (scene === "delete-mcp") env.PORACODE_CAPTURE_THREAD_ID = "smoke-fork-source";
  const shots = [];
  for (const [i, p] of plans.entries()) {
    const script = join(profile, "gesture-" + i + ".json");
    const file = probe ? join(profile, "probe-" + i + ".png") : join(p.dir, "desktop.png");
    const tree = file.replace(/\.png$/u, ".json");
    await rm(tree, { force: true });
    await rm(file, { force: true });
    if (events[i].length) await writeFile(script, JSON.stringify({ events: events[i] }));
    // "thread" retains the prepared model without navigating to a new draft.
    shots.push({
      file,
      tree,
      scene: "thread",
      theme: p.theme,
      width: p.width,
      height: p.height,
      ...(events[i].length ? { script } : {}),
    });
  }
  await writeFile(env.PORACODE_CAPTURE_SET, JSON.stringify(shots));
  const proc = await pair(async () =>
    spawnSync(join(repo, "tmp/blood/kit/deep"), ["--scene", "remote", "--snap", shots[0].file], {
      env,
      cwd: profile,
      input: (await link()).href,
      timeout: 30000 + shots.length * 2000,
      encoding: "utf8",
    }),
  );
  assert.equal(proc.status, 0, "Desktop " + scene + " failed " + proc.stderr?.slice(-250));
  assert.match(proc.stdout, /Managed session connected/u);
  if (guarded.has(scene)) {
    assert.match(proc.stderr, /guard:(idle|write)/u);
    job.write = proc.stderr.includes("guard:write");
  }
  return Promise.all(shots.map((s) => readTree(s.file)));
}

function hoverTarget(scene, ref, after) {
  const wanted = {
    "sidebar-options-hover": "Sort by created",
    "thread-context-menu-hover": "Rename",
  }[scene];
  const options = ref.filter((c) => /^(option|menuitem)/u.test(c.role));
  const same = (a, b) => a.label.trim().toLowerCase() === b.label.trim().toLowerCase();
  const candidate = (r) => after.find((c) => same(c, r) && c.w > 50);
  const target = wanted
    ? ref.find((c) => c.label === wanted)
    : (options.find(candidate) ?? options[0]);
  assert.ok(
    target,
    "Missing reference menu item for " + scene + " " + JSON.stringify(options.map((c) => c.label)),
  );
  return { label: target.label, targets: [target, candidate(target) ?? null] };
}

async function captureReference(job, p, probe) {
  const { page, scene, readyPullRequests, referenceThread } = job;
  const { width, height, theme, dir } = p;
  const cdp = await page.context().newCDPSession(page);
  const ref = join(dir, "electron.png");
  try {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.evaluate(
      (t) => window.__poracodeDev.stores.sharedSettings.getState().setThemeMode(t),
      theme,
    );
    await page.waitForFunction(
      (t) => document.documentElement.classList.contains("dark") === (t === "dark"),
      theme,
      { timeout },
    );
    await page.keyboard.press("Escape");
    await page.mouse.move(width - 2, 2);
    await reference(
      page,
      scene,
      () => readyPullRequests(page, false, width, true, "pr-changes"),
      referenceThread,
      job.newsTip,
    );
    await page.waitForTimeout(360);
    await settleReference(page);
    if (probe) {
      await captureControls(page, ref, true, { layout: false });
      p.hover = hoverTarget(scene, await readTree(ref), probe);
      const { x, y } = middle(p.hover.targets[0]);
      await page.mouse.move(x, y);
      await page.waitForTimeout(180);
    }
    if (scene.startsWith("cmdk")) {
      // Playwright's visible state includes opacity-zero elements. Wait for
      // the actual dialog to paint before capturing the frame and its tree.
      await page.waitForFunction(
        () => {
          const dialog = document.querySelector('[role="dialog"][aria-label="Search"]');
          const result = dialog?.querySelector('[role="option"]');
          return (
            result?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
            !result.closest('[inert], [aria-hidden="true"]')
          );
        },
        undefined,
        { timeout },
      );
    }
    await page.screenshot({ path: ref });
    p.hints = await captureLayout(page);
    await captureControls(page, ref, true);
    if (scene.startsWith("cmdk")) {
      const field = page.getByPlaceholder(/Search threads, commands/u);
      assert.ok(await field.isVisible(), "Command palette closed during capture");
      assert.equal(await field.inputValue(), scene === "cmdk-query" ? "settings" : "");
      assert.ok(
        (await readTree(ref)).some((control) => control.role === "option"),
        "Missing palette results",
      );
    }
    if (scene.startsWith("mcp-editor-") && scene !== "mcp-editor-env") {
      // The Scope menu makes the rest of the modal inert. Retain the
      // visible bounds of the two painted footer actions separately.
      const footer = await page.evaluate(() =>
        [...document.querySelectorAll("button")]
          .filter(
            (el) =>
              ["Cancel", "Add"].includes(el.innerText.trim()) &&
              el.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
          )
          .map((el) => {
            const { x, y, width: w, height: h } = el.getBoundingClientRect();
            return { role: "button", label: el.innerText.trim(), x, y, w, h };
          }),
      );
      assert.deepEqual(footer.map((c) => c.label).sort(), ["Add", "Cancel"]);
      p.extraRefControls = footer;
    }
  } catch (error) {
    await page.screenshot({ path: join(dir, "reference-failure.png") });
    throw error;
  } finally {
    if (scene.startsWith("mcp-editor-")) {
      // The Scope menu makes the editor inert. Escape it first and wait
      // for its portal to unmount before cancelling the parent dialog.
      const option = page.getByRole("menuitemradio", { name: "Global", includeHidden: true });
      if (await option.isVisible()) {
        await page.keyboard.press("Escape");
        await option.waitFor({ state: "detached", timeout });
      }
      const title = page.getByText("New MCP server", { exact: true });
      if (await title.isVisible()) await button(page, "Cancel").click({ timeout });
      await title.waitFor({ state: "detached", timeout });
    } else {
      await page.keyboard.press("Escape");
      if (scene.startsWith("cmdk")) {
        const search = page.getByPlaceholder(/Search threads, commands/u);
        await search.waitFor({ state: "detached", timeout });
      }
    }
    if (scene === "sidebar-collapsed" && (await button(page, "Show sidebar").isVisible()))
      await button(page, "Show sidebar").click({ timeout });
    await page.evaluate(() => {
      const panel = window.__poracodeDev.stores.panel.getState();
      panel.closePullRequestsOverlay();
      panel.closeAutomationsOverlay();
      panel.closeSettings();
    });
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await cdp.detach();
  }
}

async function capture(job) {
  const { scene, plans } = job;
  for (const p of plans) await mkdir(p.dir, { recursive: true });
  const events = plans.map(() => []);
  const hover = scene.endsWith("-hover");
  if (triggers[scene]) {
    const base = (job.draft.trees ??= await native(job, events, true));
    for (const [i, tree] of base.entries()) {
      const trigger = tree.find((c) => c.label === triggers[scene]);
      assert.ok(trigger, "Missing native trigger " + triggers[scene]);
      events[i].push({ type: "tap", t: 0.01, ...middle(trigger) });
    }
  }
  const probes = hover ? await native(job, events, true) : [];
  if (!guarded.has(scene))
    for (const [i, p] of plans.entries()) {
      await captureReference(job, p, probes[i]);
      const item = p.hover?.targets[1];
      if (item) events[i].push({ type: "move", t: 0.045, ...middle(item) });
    }
  const trees = await native(job, events);
  if (scene === "sidebar-expanded") job.draft.trees = trees;
  for (const [i, { dir }] of plans.entries()) {
    if (guarded.has(scene)) {
      const actions = trees[i]
        .filter((c) => c.role === "button" && c.w >= 16 && c.h >= 16)
        .map((c) => c.label);
      const confirmation =
        actions.includes("Dismiss dialog") &&
        actions.includes("Cancel") &&
        actions.some((name) => /^(Delete|Remove)( Project| server)?$/iu.test(name));
      const guard = { scene, confirmation, mutationIntents: Number(job.write) };
      await writeFile(join(dir, "guard.json"), JSON.stringify(guard));
      console.log("Destructive guard", JSON.stringify(guard));
      if (!confirmation || job.write) process.exitCode = 2;
    } else {
      const report = await inspectCapture(
        [join(dir, "electron.png"), join(dir, "desktop.png")],
        join(dir, "electron-native"),
        2,
        {
          ...sceneOptions(scene, plans[i].theme, plans[i]),
          hover: plans[i].hover,
          extraRefControls: plans[i].extraRefControls,
          hints: plans[i].hints,
        },
      );
      if (report.auditStatus) process.exitCode = 2;
    }
  }
}

export async function deepScenes(context) {
  const { scenes, themes, dimensions, root } = context;
  const draft = {};
  const errors = [];
  for (const scene of scenes.split(",")) {
    const plans = [];
    for (const theme of themes.split(","))
      for (const size of scene.startsWith("mcp-editor-") ? ["540x720"] : dimensions.split(",")) {
        const [width, height] = size.split("x").map(Number);
        plans.push({ theme, width, height, dir: join(root, scene, theme, size) });
      }
    try {
      await capture({ ...context, scene, plans, draft });
    } catch (error) {
      console.error(
        scene,
        error.message.replace(/(?:wss?|https?):\S+/gu, "[local test URL]").slice(0, 600),
      );
      errors.push(scene);
    }
  }
  assert.equal(errors.length, 0, "Incomplete captures " + errors.join(", "));
}
