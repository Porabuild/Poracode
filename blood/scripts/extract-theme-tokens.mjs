// Read the real renderer cascade with the same Tailwind import order. All
// rendering and measurement is local. No app, profile or host is involved.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderBundle } from "./renderer-probes.mjs";
import { chromium } from "playwright";
import postcss from "postcss";

const bloodRoot = fileURLToPath(new URL("../", import.meta.url));
const repo = dirname(resolve(bloodRoot));
const renderer = join(repo, "src", "renderer");
const target = join(bloodRoot, "packages", "protocol", "theme_defaults_generated.blood");
const modes = ["dark", "light"];
const displays = ["Electron", "DesktopPwa", "MobilePwa"];
const densities = ["compact", "default", "spacious"];

export async function rendererStyles() {
  process.env.RAYON_NUM_THREADS ??= "2";
  const { default: tailwind } = await import("@tailwindcss/postcss");
  const from = join(renderer, "tailwind.css");
  const input = await readFile(from, "utf8");
  const { css } = await postcss([
    tailwind({ base: repo, optimize: { minify: true }, transformAssetUrls: false }),
  ]).process(input, { from });
  for (const name of [
    "--content-surface-fill",
    "--settings-row-py",
    "--right-panel-sheet-bg",
    "--hairline-soft",
    "--backdrop",
    "--inline-alert-border",
  ]) {
    assert.ok(css.includes(name), "Missing renderer CSS source for " + name);
  }
  const diff = await readFile(
    join(repo, "node_modules/@git-diff-view/react/styles/diff-view.css"),
    "utf8",
  );
  return css + "\n" + diff;
}

// Use the same function that writes --hairline-*, density and font stacks
// in the renderer. The settings import in that module is type-only.
async function preferencesScript() {
  const script = await renderBundle(
    join(bloodRoot, "scripts", "theme-controls.jsx"),
    "rendererAppearance",
  );
  return new TextDecoder().decode(script);
}

async function setup(page, css) {
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "https://theme.test") return route.abort();
    const file = basename(url.pathname);
    if (file === "index.html")
      return route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><html lang='en'><head><meta charset='utf-8' /></head><body></body></html>",
      });
    if (file === "Geist-Variable.woff2" || file === "GeistMono-Variable.woff2") {
      return route.fulfill({ path: join(renderer, "fonts", file), contentType: "font/woff2" });
    }
    return route.abort();
  });
  await page.goto("https://theme.test/index.html");
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: await preferencesScript() });
  await page.evaluate(async () => {
    await document.fonts.load('14px "Geist"');
    if (!(await document.fonts.load('12px "Geist Mono"')).length)
      throw Error("Missing renderer mono face");
    await document.fonts.ready;
    if (!document.fonts.check('14px "Geist"')) throw Error("Missing renderer typeface");
  });
}

function extract({ display, theme, densities: steps, assets }) {
  window.rendererAppearance.resetAdaptiveLayoutForTest();
  const root = document.documentElement;
  const compact = display === "MobilePwa";
  const native = display === "Electron";
  root.className = theme;
  root.dataset.theme = theme;
  root.dataset.themePreset = "default";
  root.dataset.windowKind = "main";
  root.dataset.clientHost = native ? "electron" : "browser";
  root.dataset.platform = native ? "darwin" : "unknown";
  root.dataset.mobilePlatform = compact ? "ios" : "macos";
  root.toggleAttribute("data-compact-layout", compact);
  root.toggleAttribute("data-coarse-input", compact);
  root.removeAttribute("data-keyboard-navigation");
  root.removeAttribute("style");
  document.body.replaceChildren();
  const element = (name, classes = "", owner = document.body) => {
    const node = document.createElement(name);
    node.className = classes;
    owner.append(node);
    return node;
  };
  const measure = element("span");
  const rootStyle = getComputedStyle(root);
  const cssVar = (name, owner = root) => {
    const val = getComputedStyle(owner)
      .getPropertyValue("--" + name)
      .trim();
    if (!val) throw Error(display + "/" + theme + " missing --" + name);
    return val;
  };
  // Resolve alpha separately. Premultiplication in an 8-bit canvas would
  // otherwise lose most of the RGB information in a 3% hairline.
  function rgb(value) {
    measure.style.color = "";
    measure.style.color = "color(from " + value + " srgb r g b / alpha)";
    if (!measure.style.color) throw Error("Cannot resolve " + value);
    const resolved = getComputedStyle(measure).color;
    const match = /^color\(srgb ([\d.\se+-]+)(?: \/ ([\d.e+-]+))?\)$/u.exec(resolved);
    if (!match) throw Error("Unexpected sRGB value " + resolved + " for " + value);
    const numbers = match[1].trim().split(/\s+/u).map(Number);
    const alpha = Number(match[2] ?? 1);
    if (numbers.length !== 3 || !numbers.every(Number.isFinite) || !Number.isFinite(alpha))
      throw Error("Invalid channel");
    const color = [...numbers, alpha]
      .map((x) => Math.max(0, Math.min(255, Math.round(255 * x))))
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("");
    return { color, alpha };
  }
  const paint = (value) => rgb(value).color;
  const token = (name, owner) => paint(cssVar(name, owner));
  const names = [
    "background",
    "content-background",
    "sidebar-background",
    "sidebar-panel-background",
    "sidebar-glass-tint",
    "window-header-background",
    "surface",
    "surface-secondary",
    "surface-tertiary",
    "content-surface-fill",
    "overlay",
    "overlay-foreground",
    "popover-surface",
    "composer-surface",
    "foreground",
    "muted",
    "overlay-muted",
    "accent",
    "accent-foreground",
    "danger",
    "danger-foreground",
    "warning",
    "warning-foreground",
    "success",
    "success-foreground",
    "default",
    "default-foreground",
    "default-hover",
    "segment",
    "row-hover",
    "row-active",
    "sidebar-row-hover",
    "sidebar-row-active",
    "field-background",
    "field-foreground",
    "field-border",
    "field-placeholder",
    "scrollbar",
    "link",
    "border",
    "separator",
    "hairline-soft",
    "hairline",
    "hairline-strong",
    "working-tone",
    "finished-tone",
    "git-branch-tone",
    "pr-merged",
    "dock-settled-title",
    "dock-settled-meta",
    "dock-settled-glyph",
    "dock-settled-glyph-soft",
    "prompt-chip-fill",
    "prompt-chip-tint",
    "prompt-chip-hover",
    "prompt-chip-active",
    "snow",
    "eclipse",
    ...["red", "orange", "amber", "green", "teal", "blue", "violet", "pink"].map(
      (x) => "project-icon-" + x,
    ),
  ];
  const color = {};
  const applied = (density, contrast) =>
    window.rendererAppearance.applyAppearancePreferences(root, {
      uiDensity: density === "default" ? "comfortable" : density,
      interfaceContrast: contrast,
    });
  applied("default", 100);
  for (const name of names) color[name] = token(name);
  // Git and pull request rows inherit the diff library's scoped variables.
  const wrapper = element("div", "diff-tailwindcss-wrapper");
  wrapper.dataset.theme = theme;
  const diff = element("div", "diff-style-root", wrapper);
  for (const kind of ["add", "del"]) {
    for (const [role, variable] of [
      ["row", "content"],
      ["gutter", "lineNumber"],
      ["highlight", "content-highlight"],
    ]) {
      color[`diff-${kind}-${role}`] = token(`diff-${kind}-${variable}--`, diff);
    }
  }
  wrapper.remove();
  for (const kind of ["add", "delete"]) {
    const rail = element("span", "lc-git-" + kind + "-rail");
    color["editor-" + kind + "-rail"] = paint(getComputedStyle(rail).backgroundColor);
    rail.remove();
  }
  // InlineAlert uses accent for the informational tone where the base
  // palette has no independent info token.
  color.info = rootStyle.getPropertyValue("--info").trim() ? token("info") : color.accent;
  color["backdrop-scrim"] = token("backdrop");
  color["sidebar-bg"] = color["sidebar-background"];
  color["drawer-scrim"] = paint(getComputedStyle(element("div", "bg-black/50")).backgroundColor);
  color["lightbox-backdrop"] = paint(
    getComputedStyle(element("div", "poracode-image-lightbox")).backgroundColor,
  );
  for (const [name, fallback] of [
    ["m-glass-surface", "composer-surface"],
    ["m-glass-card-surface", "content-surface-fill"],
    ["m-glass-border", "hairline"],
    ["m-list-row-surface", "content-surface-fill"],
  ])
    color[name] = rootStyle.getPropertyValue("--" + name).trim() ? token(name) : color[fallback];
  color["focus-pointer"] = token("focus");
  root.setAttribute("data-keyboard-navigation", "");
  color["focus-ring"] = token("focus");
  root.removeAttribute("data-keyboard-navigation");
  const right = element("section", "poracode-right-panel-sheet");
  color["right-panel"] = token("right-panel-sheet-bg", right);
  color["right-panel-border"] = paint(getComputedStyle(right).borderLeftColor);
  const divider = element("div", "poracode-right-split-divider");
  const activeDivider = element("div", "poracode-right-split-divider");
  activeDivider.dataset.dragging = "true";
  const grip = getComputedStyle(divider, "::after");
  const activeGrip = getComputedStyle(activeDivider, "::after");
  color["split-hover"] = paint(grip.backgroundColor);
  color["split-press"] = paint(activeGrip.backgroundColor);
  const px = (value) => {
    if (!value.endsWith("px")) throw Error("Expected pixel dimension, got " + value);
    return Number.parseFloat(value);
  };
  function length(name) {
    measure.style.fontSize = cssVar(name);
    return px(getComputedStyle(measure).fontSize);
  }
  // A rem inset is a used layout length. A font-size probe can retain
  // fractions discarded by Chromium before it positions opposite edges.
  function layoutLength(name) {
    const probe = element("div");
    probe.style.cssText = "position:absolute;inset:auto;height:0;width:var(--" + name + ")";
    const width = probe.getBoundingClientRect().width;
    probe.remove();
    if (!(width > 0)) throw Error("No used layout width for --" + name);
    return width;
  }
  const nudge = element("span", "poracode-sidebar-project-nudge");
  const mobileShell = element("div", "poracode-shell");
  mobileShell.dataset.mobileNavigation = "";
  mobileShell.dataset.mobileHome = "";
  const overlayHeader = element("div", "poracode-overlay-header", mobileShell);
  const overlayStyle = getComputedStyle(overlayHeader, "::before");
  const edge = compact
    ? {
        background: overlayStyle.backgroundImage,
        filter: overlayStyle.backdropFilter,
        mask: overlayStyle.maskImage,
        extension: -px(overlayStyle.bottom),
        header: length("m-page-header-safe-zone"),
        shadows: [],
      }
    : null;
  if (
    edge &&
    (edge.extension <= 0 || edge.filter === "none" || !edge.mask.startsWith("linear-gradient("))
  ) {
    throw Error("Review compact header edge");
  }
  const shade = element("div", "modal__backdrop modal__backdrop--opaque");
  color["modal-backdrop"] = paint(getComputedStyle(shade).backgroundColor);
  const container = element("div", "modal__container", shade);
  const modal = element(
    "div",
    "modal__dialog modal__dialog--scroll-inside modal__dialog--lg max-w-[560px]",
    container,
  );
  const close = element("button", "close-button close-button--default modal__close-trigger", modal);
  const closeGlyph = element("span", "size-4", close);
  const header = element("div", "modal__header", modal);
  header.setAttribute("data-direct-modal-icon", "");
  const leading = element("span", "modal__icon bg-default text-foreground", header);
  element("span", "size-5", leading);
  const title = element("h2", "modal__heading", header);
  const subtitle = element("p", "text-xs text-muted", header);
  const body = element("div", "modal__body modal__body--scroll-inside flex flex-col gap-3", modal);
  const footer = element("div", "modal__footer", modal);
  const confirm = element(
    "div",
    "alert-dialog__dialog alert-dialog__dialog--md max-w-[440px]",
    container,
  );
  const tooltip = element("div", "tooltip pointer-events-none");
  tooltip.setAttribute("role", "tooltip");
  tooltip.textContent = "Search";
  const popover = element("section", "poracode-popover-surface");
  const listbox = element("div", "popover__dialog overflow-hidden", popover);
  const list = element(
    "div",
    "list-box list-box--default poracode-menu max-h-60 overflow-y-auto",
    listbox,
  );
  const option = element(
    "div",
    "list-box-item list-box-item--default focus-visible:outline-none",
    list,
  );
  option.setAttribute("data-slot", "list-box-item");
  const optionText = element("label", "label min-w-0 flex-1 truncate", option);
  optionText.setAttribute("data-slot", "label");
  const backdrop = element("div", "modal__backdrop modal__backdrop--opaque m-sheet-backdrop");
  backdrop.setAttribute("data-entered", "");
  const sheet = element("div", "m-sheet", backdrop);
  const grabber = element("div", "m-sheet-grabber", sheet);
  const grabberBar = element("span", "", grabber);
  const sheetTitle = element("div", "m-sheet-head", sheet);
  const sheetList = element("div", "m-sheet-list", sheet);
  const sheetItem = element("button", "m-sheet-action", sheetList);
  color["m-sheet-surface"] = paint(getComputedStyle(sheet).backgroundColor);
  color["sheet-backdrop"] = paint(getComputedStyle(backdrop).backgroundColor);
  color["sheet-edge"] = paint(getComputedStyle(sheet).borderTopColor);
  color["sheet-handle"] = paint(getComputedStyle(grabberBar).backgroundColor);
  color["sheet-hover"] = token("row-hover", sheet);
  color["sheet-active"] = token("row-active", sheet);
  color["modal-close"] = paint(getComputedStyle(close).color);
  color["modal-muted"] = token("muted", modal);
  for (const tone of ["default", "accent", "danger", "warning", "success"]) {
    const icon = element("span", "alert-dialog__icon alert-dialog__icon--" + tone, modal);
    const computed = getComputedStyle(icon);
    color["dialog-icon-" + tone + "-bg"] = paint(computed.backgroundColor);
    color["dialog-icon-" + tone + "-fg"] = paint(computed.color);
  }
  for (const tone of ["danger", "warning", "success", "info"]) {
    const sample = element("div", "inline-alert inline-alert--" + tone);
    for (const name of ["bg", "fg", "border"])
      color["inline-alert-" + tone + "-" + name] = token("inline-alert-" + name, sample);
  }
  // Skip Tailwind's transparent layers. Floating actions have a separate
  // contact shadow and a softer ambient shadow. Capture both from CSS.
  function shadows(node, role, floating = false) {
    const value = getComputedStyle(node).boxShadow;
    const painted = [];
    for (const layer of value.split(/, (?=rgba?\(|color\(|okl)/u)) {
      if (layer === "none") continue;
      const parts = /^(.+\)) (-?[.\d]+px) (-?[.\d]+px) ([.\d]+px) (-?[.\d]+px)$/u.exec(layer);
      if (!parts) throw Error("Unsupported layer on " + role + " " + layer);
      const ink = rgb(parts[1]);
      if (ink.alpha === 0) continue;
      if (
        px(parts[2]) !== 0 ||
        px(parts[5]) !== 0 ||
        (!floating && !ink.color.startsWith("000000"))
      )
        throw Error("Unrepresentable shadow on " + role + " " + layer);
      if (floating) {
        color["floating-shadow-" + (painted.length ? "ambient" : "contact")] = ink.color;
        edge.shadows.push(layer);
      }
      painted.push({ dy: px(parts[3]), blur: px(parts[4]), alpha: ink.alpha });
    }
    return painted;
  }
  function shadow(node, role) {
    const painted = shadows(node, role);
    if (painted.length > 1) throw Error("New shadow stack on " + role);
    const layer = painted[0] ?? { dy: 0, blur: 0, alpha: 0 };
    return layer;
  }
  const settings = element("div", compact ? "m-settings__body" : "");
  const group = element("div", "settings-group content-surface-group", settings);
  const row = element("div", "settings-row flex items-center justify-between gap-4", group);
  const text = element("div", "settings-row__text", row);
  const label = element("p", "settings-row__title text-sm font-medium", text);
  const desc = element("p", "settings-row__description mt-0.5 text-xs text-muted", text);
  const sidebar = element("div", "poracode-sidebar-aside");
  const hadNativeMaterial = root.hasAttribute("data-native-material");
  const prevSidebarGlass = root.dataset.sidebarGlass;
  root.removeAttribute("data-native-material");
  root.dataset.sidebarGlass = "on";
  const sidebarGlassStyle = getComputedStyle(sidebar);
  color["sidebar-row-active-glass"] = token("row-active", sidebar);
  const sidebarBgImage = sidebarGlassStyle.backgroundImage;
  const sidebarGrad = /^linear-gradient\((.*)\)$/u.exec(sidebarBgImage);
  if (!sidebarGrad) throw Error("Expected sidebar fallback linear-gradient, got " + sidebarBgImage);
  const sidebarParts = sidebarGrad[1].split(/, (?=[a-z]+\()/u);
  const sidebarStops = sidebarParts[0].includes("(") ? sidebarParts : sidebarParts.slice(1);
  if (sidebarStops.length !== 2) {
    throw Error("Expected 2-stop sidebar fallback gradient, got " + sidebarBgImage);
  }
  const stopColor = (stop) => stop.replace(/\s+[\d.]+%$/u, "").trim();
  color["sidebar-fallback-top"] = paint(stopColor(sidebarStops[0]));
  color["sidebar-fallback-bottom"] = paint(stopColor(sidebarStops[1]));
  if (prevSidebarGlass === undefined) delete root.dataset.sidebarGlass;
  else root.dataset.sidebarGlass = prevSidebarGlass;
  if (hadNativeMaterial) root.dataset.nativeMaterial = "on";
  const section = element(
    "p",
    "px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted/70",
    sidebar,
  );
  const dialogTitle = element("div", "text-lg font-semibold", modal);
  const heading = element(
    "h2",
    "mb-3 text-xs font-semibold uppercase tracking-[0.12em] text-muted",
  );
  const live = window.rendererAppearance.mountControls(element("div"));
  const { buttons: controls, switchNode, track, thumb, ghost, danger, picker } = live;
  const emptyShadow = { dy: 0, blur: 0, alpha: 0 };
  color["floating-shadow-contact"] = paint("transparent");
  color["floating-shadow-ambient"] = paint("transparent");
  // Measure the shell, nested field and disabled action separately. On
  // phones the outer bubble owns the material under the draft's field wash.
  const composerStyles = {
    "composer-submit": live.composer,
    "composer-disabled": live.composerDisabled,
    "composer-add": live.composerAdd,
    "composer-mode": live.composerMode,
    "composer-collapsed-add": live.compactAdd,
    "composer-collapsed-voice": live.compactMic,
  };
  for (const [name, node] of Object.entries(composerStyles)) {
    const css = getComputedStyle(node);
    color[name + "-bg"] = paint(css.backgroundColor);
    color[name + "-fg"] = paint(css.color);
    for (const state of ["hovered", "pressed"]) {
      const probe = node.cloneNode(true);
      probe.style.transition = "none";
      probe.setAttribute("data-" + state, "true");
      node.parentNode.append(probe);
      color[name + "-" + state] = paint(getComputedStyle(probe).backgroundColor);
      probe.remove();
    }
  }
  for (const [name, node] of Object.entries({
    "composer-outer": compact ? live.composerBubble : live.composerDraft,
    "composer-editor": live.composerDraft,
    "composer-reply": live.composerReply,
  })) {
    const css = getComputedStyle(node);
    color[name + "-fill"] = paint(css.backgroundColor);
    color[name + "-edge"] = paint(css.borderTopColor);
  }
  const relief = compact ? shadows(live.floating, "floating action", true) : [];
  if (compact && relief.length !== 2) throw Error("Review mobile floating shadow layers");
  const activeCircle = live.floating.cloneNode(true);
  activeCircle.style.transition = "none";
  activeCircle.dataset.pressed = "true";
  live.floating.parentNode.append(activeCircle);
  color["m-glass-pressed"] = paint(getComputedStyle(activeCircle).backgroundColor);
  activeCircle.remove();
  color["thread-row-text"] = paint(getComputedStyle(live.threadRow).color);
  color["thread-row-active-text"] = paint(getComputedStyle(live.activeThread).color);
  color["thread-row-muted"] = token("muted", live.threadRow);
  // Chromium snaps the inline baseline before centering a flex item.
  // Read its real offset from the line box, independent of the label.
  const baseline = (el, trimCap = false) => {
    const marker = document.createElement("span");
    marker.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
    const line = document.createElement("span");
    line.style.cssText =
      "display:block;position:absolute;top:0;left:0;padding:0;line-height:inherit;white-space:nowrap";
    line.append("Hg", marker);
    el.append(line);
    const css = getComputedStyle(el);
    const box = line.getBoundingClientRect();
    const context = document.createElement("canvas").getContext("2d");
    context.font = css.fontWeight + " " + css.fontSize + " " + css.fontFamily;
    const glyphs = context.measureText("Hg");
    const offset = marker.getBoundingClientRect().y - box.y - box.height / 2;
    if (trimCap) {
      // Native single-line text_trim .Cap centers on half of the typeface
      // cap height. Use the actual inline baseline and CSS cap unit.
      marker.style.height = "1cap";
      const cap = marker.getBoundingClientRect().height;
      line.remove();
      if (!(cap > 0)) throw Error("Missing font cap height");
      return offset - cap / 2;
    }
    line.remove();
    return offset - Math.floor((glyphs.fontBoundingBoxAscent - glyphs.fontBoundingBoxDescent) / 2);
  };
  for (const [index, name] of ["normal", "warning", "danger"].entries()) {
    color["context-ring-" + name] = paint(getComputedStyle(live.ringProgress[index]).stroke);
  }
  color["context-ring-unknown"] = paint(
    getComputedStyle(live.unknownRing).getPropertyValue("--lc-context-ring"),
  );
  color["context-ring-track"] = paint(getComputedStyle(live.ringTrack).stroke);
  color["quota-track"] = paint(getComputedStyle(live.usageTrack).stroke);
  color["quota-exhausted"] = paint(getComputedStyle(live.usageExhausted).stroke);
  const statuses = {};
  for (const tone of ["inactive", "working", "finished"]) {
    const node = element("span", "poracode-provider-icon poracode-provider-icon--" + tone);
    node.style.animation = "none";
    const computed = getComputedStyle(node);
    color["mark-" + tone] = paint(computed.color);
    statuses[tone] = computed;
  }
  const avatar = getComputedStyle(live.avatar);
  const colored = getComputedStyle(live.coloredAvatar);
  const avatarEdge = avatar.boxShadow.match(/(\d+(?:\.\d+)?)px inset$/u);
  const avatarGradient = colored.backgroundImage.match(/rgba\([0-9, ]+, ([.\d]+)\)/u);
  if (!avatarEdge || !avatarGradient)
    throw Error(
      "Review project avatar shadow and gradient " +
        avatar.boxShadow +
        " " +
        colored.backgroundImage,
    );
  color["avatar-neutral"] = paint(avatar.backgroundColor);
  color["pr-draft"] = paint(getComputedStyle(element("span", "text-gray-400")).color);
  const type = (node) => {
    if (!node.hasChildNodes() && !node.matches("input,textarea")) node.textContent = "Ab";
    const computed = getComputedStyle(node);
    const line =
      computed.lineHeight === "normal"
        ? node.getBoundingClientRect().height
        : px(computed.lineHeight);
    return {
      size: px(computed.fontSize),
      line_height: line,
      tracking: computed.letterSpacing === "normal" ? 0 : px(computed.letterSpacing),
      weight: Number(computed.fontWeight),
    };
  };
  const mono = element("span", "text-xs leading-5");
  const editor = element("span", "");
  mono.style.fontFamily = editor.style.fontFamily = '"Geist Mono", monospace';
  editor.style.fontSize = assets.editor.fontSize + "px";
  editor.style.lineHeight = assets.editor.lineHeight + "px";
  const textSamples = {
    tooltip_label: tooltip,
    code_line: mono,
    editor_line: editor,
    label,
    description: desc,
    section,
    heading,
    dialog_title: dialogTitle,
    modal_heading: title,
    modal_subtitle: subtitle,
    modal_body: body,
    sheet_title: sheetTitle,
    sheet_action: sheetItem,
    menu_label: optionText,
  };
  for (const size of ["xs", "sm", "base", "lg", "xl", "2xl"])
    textSamples["text_" + size] = element("p", "text-" + size);
  textSamples.avatar_md = live.avatar;
  textSamples.avatar_xs = live.smallAvatar;
  const settingsSection = element("div", "flex flex-col gap-[var(--settings-section-gap,1.25rem)]");
  color["switch-track"] = token("switch-control-bg", switchNode);
  color["switch-track-hover"] = token("switch-control-bg-hover", switchNode);
  color["switch-thumb"] = paint(getComputedStyle(thumb).backgroundColor);
  for (const [role, node] of [
    ["disabled", live.disabledThumb],
    ["selected-disabled", live.selectedDisabledThumb],
  ]) {
    const style = getComputedStyle(node);
    const tint = style.backgroundColor;
    const alpha = Number(style.opacity) * 100;
    color["switch-thumb-" + role] = paint(`color-mix(in srgb, ${tint} ${alpha}%, transparent)`);
  }
  color["search-placeholder"] = paint(getComputedStyle(live.searchEdit, "::placeholder").color);
  color["search-glyph"] = paint(getComputedStyle(live.searchIcon).color);
  color["trigger-glyph"] = paint(getComputedStyle(live.chevron).color);
  color["checkbox-edge"] = paint(getComputedStyle(live.checkboxTrack).borderColor);
  color["checkbox-fill"] = paint(getComputedStyle(live.checkboxTrack).backgroundColor);
  for (const [state, attr] of [
    ["hover", "data-hovered"],
    ["active", "data-focused"],
  ]) {
    const probe = live.inputs[1].cloneNode();
    probe.style.transition = "none";
    probe.setAttribute(attr, "true");
    live.inputs[1].parentNode.append(probe);
    const fieldStyle = getComputedStyle(probe);
    color["field-edge-" + state] = paint(fieldStyle.borderColor);
    color["field-fill-" + state] = paint(fieldStyle.backgroundColor);
    probe.remove();
  }
  for (const key of ["button-bg", "button-bg-hover", "button-bg-pressed", "button-fg"]) {
    color["picker-" + key] = token(key, picker);
    color["danger-" + key] = token(key, danger);
  }
  color["section-label"] = paint(getComputedStyle(section).color);
  for (const key of ["button-bg", "button-bg-hover", "button-bg-pressed", "button-fg"])
    color[key] = token(key, controls[0]);
  color["ghost-button-fg"] = paint(getComputedStyle(ghost).color);
  color["icon-button-subtle"] = paint(getComputedStyle(live.iconProbes[1]).color);
  for (const key of ["button-bg-hover", "button-bg-pressed"])
    color["ghost-" + key] = token(key, ghost);
  color.white = paint("white");
  color.black = paint("black");
  for (const [idx, part] of ["tile", "ink", "dot"].entries())
    color["brand-" + part] = paint(assets.fills[idx]);
  for (const [name, value] of Object.entries({ ...assets.marker, ...assets.syntax[theme] }))
    color[name] = paint(value);
  const avatars = assets.avatars.map((value) => [value, paint(value)]);
  const series = assets.series.map(paint);
  const containers = {};
  for (const density of steps) {
    applied(density, 100);
    const item = getComputedStyle(row);
    const search = live.searchGroup.getBoundingClientRect();
    const searchEdit = live.searchEdit.getBoundingClientRect();
    const searchGlyph = live.searchIcon.getBoundingClientRect();
    const trigger = live.trigger.getBoundingClientRect();
    const chevron = live.chevron.getBoundingClientRect();
    const toggle = track.getBoundingClientRect();
    const check = getComputedStyle(live.checkboxTrack);
    const area = getComputedStyle(live.area);
    textSamples.form_input = live.inputs[1];
    textSamples.form_search = live.searchEdit;
    textSamples.form_area = live.area;
    textSamples.form_select = live.selectValue;
    const metrics = {
      rail_side: live.railItem.getBoundingClientRect().width,
      rail_glyph: live.railItem.querySelector("svg").getBoundingClientRect().width,
      rail_footer_glyph: live.railFooter.querySelector("svg").getBoundingClientRect().width,
      tooltip_inset: px(getComputedStyle(tooltip).paddingLeft),
      tooltip_limit: px(getComputedStyle(tooltip).maxWidth),
      split_thickness: px(getComputedStyle(divider).height),
      split_mark: px(grip.height),
      split_hover_width: px(grip.width),
      split_active_width: px(activeGrip.width),
      sidebar_project_shift: new DOMMatrix(
        getComputedStyle(nudge).transform === "none"
          ? undefined
          : getComputedStyle(nudge).transform,
      ).f,
      thread_caption_height: live.threadRow
        .querySelector("[data-thread-project]")
        .parentElement.parentElement.getBoundingClientRect().height,
      thread_project_line: px(
        getComputedStyle(live.threadRow.querySelector("[data-thread-project]")).lineHeight,
      ),
      chrome_wordmark_width: live.wordmark.getBoundingClientRect().width,
      chrome_wordmark_height: live.wordmark.getBoundingClientRect().height,
      floating_side: live.floating.getBoundingClientRect().height,
      floating_border: px(getComputedStyle(live.floating).borderTopWidth),
      header_action_side: live.headerAction.getBoundingClientRect().height,
      page_inset: compact ? layoutLength("m-page-inline") : 0,
      thread_row_height: live.threadRow.getBoundingClientRect().height,
      thread_row_gap: px(getComputedStyle(live.threadRow).columnGap),
      thread_row_pad: px(getComputedStyle(live.threadRow).paddingLeft),
      thread_row_radius: px(getComputedStyle(live.threadRow).borderTopLeftRadius),
      context_trigger_width: live.indicator.getBoundingClientRect().width,
      context_trigger_height: live.indicator.getBoundingClientRect().height,
      context_trigger_radius: px(getComputedStyle(live.indicator).borderTopLeftRadius),
      context_ring_side: px(getComputedStyle(live.unknownRing).width),
      context_ring_stroke: px(getComputedStyle(live.ringTrack).strokeWidth),
      context_ring_radius: live.ringTrack.r.baseVal.value,
      mark_opacity: Number(statuses.inactive.opacity),
      avatar_md_side: px(getComputedStyle(live.avatar).width),
      avatar_xs_side: px(getComputedStyle(live.smallAvatar).width),
      avatar_md_radius: px(getComputedStyle(live.avatar).borderTopLeftRadius),
      avatar_xs_radius: px(getComputedStyle(live.smallAvatar).borderTopLeftRadius),
      avatar_edge: Number(avatarEdge[1]),
      avatar_gradient_alpha: Number(avatarGradient[1]),
      disabled_opacity: Number(getComputedStyle(live.disabled).opacity),
      composer_control_height: px(getComputedStyle(live.composer).height),
      composer_icon: px(getComputedStyle(live.composer.querySelector("svg")).width),
      composer_disabled_alpha: Number(getComputedStyle(live.composerDisabled).opacity),
      composer_mode_gap: px(getComputedStyle(live.composerMode).columnGap),
      composer_mode_inset: px(getComputedStyle(live.composerMode).paddingLeft),
      composer_mode_radius: px(getComputedStyle(live.composerMode).borderTopLeftRadius),
      composer_outer_radius: px(
        getComputedStyle(compact ? live.composerBubble : live.composerDraft).borderTopLeftRadius,
      ),
      composer_outer_edge: px(
        getComputedStyle(compact ? live.composerBubble : live.composerDraft).borderTopWidth,
      ),
      composer_toolbar_height: Math.max(
        px(getComputedStyle(live.composer).height),
        2.25 * px(rootStyle.fontSize),
      ),
      button_radius: px(getComputedStyle(controls[0]).borderTopLeftRadius),
      tight_gap: px(getComputedStyle(live.tight).columnGap),
      toolbar_width: live.toolbar.getBoundingClientRect().width,
      switch_hit_height: switchNode.getBoundingClientRect().height,
      switch_thumb_width: thumb.getBoundingClientRect().width,
      switch_thumb_height: thumb.getBoundingClientRect().height,
      switch_width: track.getBoundingClientRect().width,
      switch_height: toggle.height,
      switch_thumb_inset: (toggle.height - thumb.getBoundingClientRect().height) / 2,
      checkbox_side: px(check.width),
      checkbox_radius: px(check.borderTopLeftRadius),
      checkbox_border: px(check.borderLeftWidth),
      checkbox_row_height: live.checkbox.getBoundingClientRect().height,
      checkbox_gap: px(getComputedStyle(live.checkbox).columnGap),
      input_border: px(getComputedStyle(live.inputs[1]).borderTopWidth),
      search_height: search.height,
      search_overflow: Math.max(0, search.top - searchEdit.top),
      search_leading: searchEdit.left - search.left,
      search_end: search.right - searchEdit.right,
      search_inset: px(getComputedStyle(live.searchEdit).paddingLeft),
      search_icon_side: searchGlyph.width,
      search_icon_start: searchGlyph.left - search.left,
      search_clear_side: px(getComputedStyle(live.searchClear).width),
      area_px: px(area.paddingLeft),
      area_py: px(area.paddingTop),
      area_min_height: px(area.minHeight),
      area_grip_size: px(area.paddingTop) + px(area.paddingBottom),
      trigger_height: trigger.height,
      trigger_inset: px(getComputedStyle(live.trigger).paddingLeft),
      trigger_top: px(getComputedStyle(live.trigger).paddingTop),
      trigger_trailing: px(getComputedStyle(live.trigger).paddingRight),
      trigger_glyph_side: chevron.width,
      trigger_glyph_end: trigger.right - chevron.right,
      picker_glyph_side: live.pickerGlyph.getBoundingClientRect().width,
      settings_section_gap: px(getComputedStyle(settingsSection).rowGap),
      settings_row_px: px(item.paddingLeft),
      settings_row_py: px(item.paddingTop),
      settings_row_gap: px(item.columnGap),
      card_radius: px(getComputedStyle(group).borderTopLeftRadius),
      card_border: px(getComputedStyle(group).borderTopWidth),
      modal_radius: px(getComputedStyle(modal).borderTopLeftRadius),
      modal_radius_base: length("poracode-modal-radius"),
      popover_radius: px(getComputedStyle(popover).borderTopLeftRadius),
      menu_inset: px(getComputedStyle(listbox).paddingLeft),
      menu_height: px(getComputedStyle(option).minHeight),
      menu_radius: px(getComputedStyle(option).borderTopLeftRadius),
      menu_label_baseline: baseline(optionText),
      code_cap_baseline: baseline(mono, true),
      editor_cap_baseline: baseline(editor, true),
      menu_px: px(getComputedStyle(option).paddingLeft),
      menu_gap: px(getComputedStyle(option).columnGap),
      modal_max_px: compact ? 0 : px(getComputedStyle(modal).maxWidth),
      confirm_max_px: compact ? 0 : px(getComputedStyle(confirm).maxWidth),
      modal_px: px(getComputedStyle(modal).paddingLeft),
      modal_py: px(getComputedStyle(modal).paddingTop),
      modal_header_gap: px(getComputedStyle(header).columnGap),
      modal_subtitle_gap: px(getComputedStyle(header).rowGap),
      modal_icon_radius: px(getComputedStyle(leading).borderTopLeftRadius),
      modal_icon_side: px(getComputedStyle(leading).width),
      modal_icon_glyph: px(getComputedStyle(leading.firstChild).width),
      modal_close_radius: px(getComputedStyle(close).borderTopLeftRadius),
      modal_close_side: px(getComputedStyle(close).width),
      modal_close_glyph: px(getComputedStyle(closeGlyph).width),
      modal_close_top: px(getComputedStyle(close).top),
      modal_close_right: px(getComputedStyle(close).right),
      modal_close_clearance: px(getComputedStyle(header).paddingRight),
      modal_body_gap: px(getComputedStyle(body).marginTop),
      modal_body_inset: px(getComputedStyle(body).paddingTop),
      modal_footer_gap: px(getComputedStyle(footer).marginTop),
      modal_button_gap: px(getComputedStyle(footer).columnGap),
      sheet_radius: px(getComputedStyle(sheet).borderTopLeftRadius),
      sheet_px: px(getComputedStyle(sheet).paddingLeft),
      sheet_py: px(getComputedStyle(sheet).paddingTop),
      sheet_border: px(getComputedStyle(sheet).borderTopWidth),
      sheet_bottom: px(getComputedStyle(sheet).paddingBottom),
      sheet_grabber: px(getComputedStyle(grabber).height),
      sheet_knob_w: px(getComputedStyle(grabberBar).width),
      sheet_knob_h: px(getComputedStyle(grabberBar).height),
      sheet_caption_x: px(getComputedStyle(sheetTitle).paddingLeft),
      sheet_caption_top: px(getComputedStyle(sheetTitle).paddingTop),
      sheet_caption_bottom: px(getComputedStyle(sheetTitle).paddingBottom),
      sheet_row_px: px(getComputedStyle(sheetItem).paddingLeft),
      sheet_row_h: px(getComputedStyle(sheetItem).minHeight),
      sheet_row_gap: px(getComputedStyle(sheetList).rowGap),
      sheet_list_after: px(getComputedStyle(sheetList, "::after").flexBasis),
      sheet_icon_gap: px(getComputedStyle(sheetItem).columnGap),
      unit: length("spacing"),
      radius: length("radius"),
      field_radius: length("field-radius"),
    };
    for (const [role, node] of Object.entries({
      draft: live.composerDraft,
      reply: live.composerReply,
    })) {
      const toolbar = getComputedStyle(node.querySelector(".poracode-composer-toolbar"));
      const input = node.querySelector(".poracode-mention-input");
      const field = getComputedStyle(input);
      const shell = getComputedStyle(node);
      const prefix = "composer_" + role + "_";
      metrics[prefix + "height"] = input.getBoundingClientRect().height;
      metrics[prefix + "line"] = px(field.lineHeight);
      metrics[prefix + "font"] = px(field.fontSize);
      metrics[prefix + "weight"] = Number(field.fontWeight);
      metrics[prefix + "inset"] = px(field.paddingLeft);
      metrics[prefix + "top"] = px(field.paddingTop);
      metrics[prefix + "before"] = px(toolbar.paddingTop);
      metrics[prefix + "after"] = px(toolbar.paddingBottom);
      metrics[prefix + "pad"] = px(toolbar.paddingLeft);
      metrics[prefix + "radius"] = px(shell.borderTopLeftRadius);
      metrics[prefix + "edge"] = px(shell.borderTopWidth);
    }
    for (const [index, name] of ["sm", "md", "lg"].entries()) {
      const control = controls[index];
      const values = getComputedStyle(control);
      const pressed = control.cloneNode(true);
      pressed.style.transition = "none";
      pressed.setAttribute("data-pressed", "true");
      control.parentElement.append(pressed);
      metrics["button_" + name + "_press"] = new DOMMatrix(getComputedStyle(pressed).transform).a;
      pressed.remove();
      metrics["button_" + name + "_height"] = control.getBoundingClientRect().height;
      metrics["button_" + name + "_inset"] = px(values.paddingLeft);
      const glyph = getComputedStyle(live.leading[index]);
      metrics["glyph_" + name + "_side"] = px(glyph.width);
      metrics["glyph_" + name + "_margin"] = px(glyph.marginLeft);
      metrics["icon_" + name + "_width"] = live.icons[index].getBoundingClientRect().width;
      metrics["input_" + name + "_height"] = live.inputs[index].getBoundingClientRect().height;
      metrics["input_" + name + "_inset"] = px(getComputedStyle(live.inputs[index]).paddingLeft);
      textSamples["button_" + name] = control;
      metrics["button_" + name + "_gap"] = values.columnGap === "normal" ? 0 : px(values.columnGap);
    }
    metrics.icon_touch = live.touch.getBoundingClientRect().width;
    for (const [index, name] of ["xs", "sm", "md"].entries()) {
      metrics["tool_icon_" + name] = live.iconProbes[index].getBoundingClientRect().width;
      metrics["raw_icon_" + name] = live.rawProbes[index].getBoundingClientRect().width;
    }
    for (const [i, name] of ["default", "compact"].entries()) {
      const alert = live.alerts[i];
      const style = getComputedStyle(alert);
      metrics["alert_" + name + "_px"] = px(style.paddingLeft);
      metrics["alert_" + name + "_py"] = px(style.paddingTop);
      textSamples["alert_" + name] = alert.querySelector("p");
    }
    const callout = live.alerts[0];
    metrics.alert_gap = px(getComputedStyle(callout).columnGap);
    metrics.alert_icon_margin = px(getComputedStyle(callout.querySelector("span")).marginTop);
    metrics.alert_action_margin = px(getComputedStyle(callout.querySelector("div.mt-2")).marginTop);
    metrics.alert_icon_size = px(getComputedStyle(callout.querySelector("svg")).width);
    metrics.group_divider = px(getComputedStyle(live.groupRow).borderBottomWidth);
    for (const [i, name] of ["compact", "default", "spacious"].entries()) {
      const style = getComputedStyle(live.empties[i]);
      metrics["empty_" + name + "_px"] = px(style.paddingLeft);
      metrics["empty_" + name + "_py"] = px(style.paddingTop);
    }
    const empty = live.empties[1];
    const emptyStyle = getComputedStyle(empty);
    textSamples.empty_title = empty.querySelector("p");
    textSamples.empty_description = empty.querySelector("p.max-w-md");
    metrics.empty_gap = px(emptyStyle.rowGap);
    metrics.empty_border = px(emptyStyle.borderTopWidth);
    metrics.empty_icon_margin = px(getComputedStyle(empty.querySelector("div.mb-1")).marginBottom);
    metrics.empty_icon_size = px(getComputedStyle(empty.querySelector("svg")).width);
    metrics.empty_action_margin = px(getComputedStyle(empty.querySelector("div.mt-2")).marginTop);
    metrics.empty_description_limit = px(getComputedStyle(textSamples.empty_description).maxWidth);
    const types = Object.fromEntries(
      Object.entries(textSamples).map(([name, node]) => [name, type(node)]),
    );
    containers[density] = { metrics, types };
  }
  const contrast = [];
  for (let n = 80; n <= 140; n++) {
    applied("default", n);
    contrast.push(
      ["hairline-soft", "hairline", "hairline-strong"].map((key) =>
        Math.round(rgb(cssVar(key)).alpha * 1000),
      ),
    );
  }
  live.unmount();
  const effects = {
    popover: shadow(popover, "popover"),
    modal: shadow(modal, "modal"),
    sheet: shadow(sheet, "sheet"),
    contact: relief[0] ?? emptyShadow,
    ambient: relief[1] ?? emptyShadow,
  };
  const popoverFilter = getComputedStyle(tooltip).backdropFilter;
  if (!popoverFilter) throw Error("Tooltip backdrop filter is unavailable");
  return { color, containers, contrast, avatars, series, effects, edge, popoverFilter };
}

function responsiveControl(key) {
  return /^(?:(?:button|input)_(?:sm|md|lg)_height|icon_(?:sm|md|lg)_width|form_(?:input|search|area|select)|search_(?:height|overflow)|trigger_(?:height|top|glyph_side|glyph_end)|picker_glyph_side)$/u.test(
    key,
  );
}

export async function collectRendererTokens() {
  const css = await rendererStyles();
  const assets = await authoredPaint();
  const browser = await chromium.launch({ args: ["--force-color-profile=srgb"] });
  try {
    const page = await browser.newPage({ reducedMotion: "reduce", serviceWorkers: "block" });
    await setup(page, css);
    const rows = [];
    for (const display of displays) {
      await page.setViewportSize(
        display === "MobilePwa" ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      );
      for (const theme of modes) {
        await page.emulateMedia({ colorScheme: theme });
        const data = await page.evaluate(extract, { display, theme, densities, assets });
        assert.deepEqual(data.contrast[20], [30, 90, 150]);
        assert.equal(data.containers.default.metrics.card_radius, 8);
        const metrics = data.containers.default.metrics;
        assert.equal(metrics.modal_radius, display === "MobilePwa" ? 0 : metrics.modal_radius_base);
        assert.equal(metrics.group_divider, metrics.card_border);
        assert.equal(metrics.empty_border, metrics.card_border);
        assert.equal(metrics.rail_side, 32);
        assert.equal(metrics.rail_glyph, 14);
        assert.equal(metrics.rail_footer_glyph, 16);
        assert.ok(metrics.tooltip_inset > 0 && metrics.tooltip_limit > metrics.tooltip_inset * 2);
        assert.equal(metrics.switch_width, 40);
        assert.equal(metrics.switch_height, 20);
        assert.equal(metrics.composer_control_height, display === "MobilePwa" ? 32 : 36);
        assert.equal(metrics.composer_draft_edge, metrics.card_border);
        assert.equal(metrics.composer_draft_radius, metrics.card_radius);
        assert.equal(metrics.composer_disabled_alpha, 1);
        assert.equal(data.color["composer-disabled-fg"], data.color.muted);
        assert.equal(
          data.color["composer-editor-fill"],
          display === "MobilePwa" ? data.color["field-background"] : data.color["composer-surface"],
        );
        for (const size of ["sm", "md", "lg"]) {
          assert.equal(metrics["button_" + size + "_height"], metrics["input_" + size + "_height"]);
          if (display === "MobilePwa") {
            assert.ok(metrics["button_" + size + "_height"] >= 44);
            assert.ok(metrics["icon_" + size + "_width"] >= 44);
          }
        }
        for (const role of ["background", "surface", "overlay", "content-surface-fill"])
          assert.ok(data.color[role].endsWith("ff"), display + " unexpected alpha on " + role);
        assert.ok(!data.color["drawer-scrim"].endsWith("00"));
        assert.ok(!data.color["lightbox-backdrop"].endsWith("00"));
        if (display === "MobilePwa") assert.equal(data.color["modal-backdrop"], data.color.overlay);
        rows.push({ display, theme, ...data });
      }
    }
    // Native windows preserve the desktop shell. The small and medium
    // CSS breakpoints still act independently on type and hit geometry.
    for (const theme of modes) {
      await page.emulateMedia({ colorScheme: theme });
      const measure = async (display, width) => {
        await page.setViewportSize({ width, height: 844 });
        return (await page.evaluate(extract, { display, theme, densities, assets })).containers;
      };
      const narrow = await measure("Electron", 390);
      const medium = await measure("Electron", 640);
      const widePhone = await measure("MobilePwa", 640);
      for (const row of rows.filter((entry) => entry.theme === theme)) {
        for (const density of densities) {
          const values = row.containers[density];
          for (const [name, source] of [
            ["narrow", narrow],
            ["medium", row.display === "MobilePwa" ? widePhone : medium],
          ]) {
            for (const section of ["metrics", "types"]) {
              const data = source[density][section];
              for (const key of Object.keys(data)) {
                if (responsiveControl(key)) values[section][name + "_" + key] = data[key];
              }
            }
          }
        }
      }
    }
    return rows;
  } finally {
    await browser.close();
  }
}

// The chart and avatar swatches are source data, distinct from UI colors.
// Read the renderer arrays rather than maintaining a second list of values.
async function authoredPaint() {
  async function palette(file, name) {
    const text = await readFile(join(renderer, "views/ProfileOverlay/parts", file), "utf8");
    const start = text.indexOf("const " + name + " = [");
    assert.ok(start >= 0, "Missing renderer palette " + name);
    const list = text.slice(start, text.indexOf("]", start));
    const values = [...list.matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
    assert.ok(values.length);
    return values;
  }
  const avatars = await palette("EditProfileDialog.tsx", "AVATAR_PALETTE");
  const series = await palette("costBreakdown.ts", "SERIES_PALETTE");
  const svg = await readFile(join(repo, "branding/assets/poracode-icon.svg"), "utf8");
  const fills = [...svg.matchAll(/fill="(#[0-9a-f]{6})"/giu)].map((m) => m[1]);
  assert.equal(fills.length, 3);
  const marker = {};
  for (const name of ["folder", "markdown", "javascript", "typescript", "file"]) {
    const data = await readFile(
      join(repo, "node_modules/material-icon-theme/icons", name + ".svg"),
      "utf8",
    );
    marker["icon-" + name] = data.match(/#[0-9a-f]{6}/iu)[0];
  }
  const syntax = {};
  for (const mode of modes) {
    const { default: scheme } = await import("@shikijs/themes/github-" + mode);
    const scopes = ["keyword", "entity", "constant", "string", "variable", "comment"];
    syntax[mode] = { "syntax-text": scheme.colors["editor.foreground"] };
    for (const scope of scopes) {
      const def = scheme.tokenColors.find((item) => [item.scope].flat().includes(scope));
      syntax[mode]["syntax-" + scope] = def.settings.foreground;
    }
  }
  const editorBody = await readFile(
    join(renderer, "views/FileEditorOverlay/parts/FileEditorPane/parts/EditorBody.tsx"),
    "utf8",
  );
  const config = /const EDITOR_OPTIONS[^=]*=\s*\{([\s\S]*?)\n\};/u.exec(editorBody)?.[1];
  const editor = {
    fontSize: Number(/\bfontSize:\s*(\d+)\s*,/u.exec(config)?.[1]),
    lineHeight: Number(/\blineHeight:\s*(\d+)\s*,/u.exec(config)?.[1]),
  };
  assert.ok(
    editor.fontSize > 0 && editor.lineHeight >= editor.fontSize,
    "Review editor font metrics",
  );
  return { avatars, series, fills, marker, syntax, editor };
}

const ident = (name) => name.replaceAll("-", "_");
function float(n) {
  assert.ok(Number.isFinite(n), "Missing CSS measure");
  const value = Number(n.toFixed(5));
  return Number.isInteger(value) ? value + ".0" : String(value);
}
function packed(hex) {
  assert.match(hex, /^[0-9a-f]{8}$/u);
  return "0x" + hex.toUpperCase() + "u32";
}
function unique(items) {
  const values = [];
  const index = items.map((item) => {
    const value = JSON.stringify(item);
    const i = values.indexOf(value);
    if (i !== -1) return i;
    values.push(value);
    return values.length - 1;
  });
  return { index, items: values.map((value) => JSON.parse(value)) };
}

export function bloodSource(rows) {
  const palette = unique(rows.map((r) => r.color));
  const geometry = unique(rows.flatMap((r) => densities.map((k) => r.containers[k])));
  const { metrics, types } = geometry.items[0];
  for (const row of rows)
    assert.deepEqual(row.contrast, rows[0].contrast, "Contrast curves diverged between contexts");
  const lines = [
    "/// Generated by node blood/scripts/extract-theme-tokens.mjs --write",
    "/// The renderer CSS cascade is authoritative. Packed colors are straight sRGB RGBA.",
    "namespace protocol",
    "",
    "@derive(Copy, Eq)",
    "pub enum ThemeSurface { Electron, DesktopPwa, MobilePwa }",
    "",
    "@derive(std.Json)",
    "pub struct ThemePaint {",
    ...Object.keys(palette.items[0]).map((k) => "    pub " + ident(k) + ":u32"),
    "}",
    "",
    "@derive(Copy)",
    "pub struct ThemeType {",
    "    pub size:f32",
    "    pub line_height:f32",
    "    pub tracking:f32",
    "    pub weight:u64",
    "}",
    "",
    "pub struct ThemeMetrics {",
    ...Object.keys(metrics).map((k) => "    pub " + k + ":f32"),
    ...Object.keys(types).map((k) => "    pub " + k + ":ThemeType"),
    "}",
    "",
    "@derive(Copy)",
    "pub struct ThemeShadow {pub dy:f32,pub blur:f32,pub alpha:f32}",
    "",
    "@derive(Copy)",
    "pub struct ThemeEffects {pub modal:ThemeShadow,pub popover:ThemeShadow,pub sheet:ThemeShadow,pub contact:ThemeShadow,pub ambient:ThemeShadow}",
    "",
    "pub struct ThemeDefaults {",
    "    pub effects:ThemeEffects",
    "    pub paint:ThemePaint",
    "    pub metrics:ThemeMetrics",
    "    pub lines:(f64,f64,f64)",
    "}",
    "",
  ];
  for (const [index, entry] of palette.items.entries()) {
    assert.deepEqual(Object.keys(entry), Object.keys(palette.items[0]));
    lines.push("priv fn css_paint_" + index + "() -> ThemePaint {", "    ThemePaint {");
    for (const [k, v] of Object.entries(entry)) lines.push("        " + ident(k) + ":" + packed(v));
    lines.push("    }", "}", "");
  }
  for (const [index, entry] of geometry.items.entries()) {
    lines.push("priv fn css_metrics_" + index + "() -> ThemeMetrics {", "    ThemeMetrics {");
    for (const [k, v] of Object.entries(entry.metrics)) lines.push("        " + k + ":" + float(v));
    for (const [k, v] of Object.entries(entry.types))
      lines.push(
        "        " +
          k +
          ":ThemeType {size:" +
          float(v.size) +
          ",line_height:" +
          float(v.line_height) +
          ",tracking:" +
          float(v.tracking) +
          ",weight:" +
          v.weight +
          "}",
      );
    lines.push("    }", "}", "");
  }
  lines.push(
    "/// Resolve a real target. Only compact web uses the mobile CSS cascade.",
    "pub fn theme_paint(surface:ThemeSurface,dark:bool) -> ThemePaint {",
    "    match surface {",
  );
  for (const [idx, display] of displays.entries()) {
    const [dark, light] = palette.index.slice(idx * 2, idx * 2 + 2);
    lines.push(
      "        ." +
        display +
        "=>if dark {css_paint_" +
        dark +
        "()} else {css_paint_" +
        light +
        "()}",
    );
  }
  lines.push(
    "    }",
    "}",
    "",
    "/// Geometry is independent of the color scheme.",
    "pub fn theme_metrics(surface:ThemeSurface,density:str) -> ThemeMetrics {",
    "    match surface {",
  );
  for (const [idx, display] of displays.entries()) {
    const [sm, md, lg] = geometry.index.slice(idx * 6, idx * 6 + 3);
    assert.deepEqual([sm, md, lg], geometry.index.slice(idx * 6 + 3, idx * 6 + 6));
    if (sm === md && md === lg) lines.push("        ." + display + "=>css_metrics_" + md + "()");
    else
      lines.push(
        "        ." + display + "=>match density {",
        '            "compact"=>css_metrics_' +
          sm +
          '(), "spacious"=>css_metrics_' +
          lg +
          "(), _=>css_metrics_" +
          md +
          "()",
        "        }",
      );
  }
  lines.push(
    "    }",
    "}",
    "",
    "/// Soft, regular and strong hairline percentages from applyAppearancePreferences.",
    "pub fn css_hairlines(contrast:u64) -> (f64,f64,f64) {",
    "    match std.num.clamp(contrast,80u64,140u64) {",
  );
  for (const [index, row] of rows[0].contrast.entries()) {
    lines.push(
      "        " +
        (index === 60 ? "_" : index + 80) +
        "=>(" +
        row.map((n) => float(n / 10)).join(",") +
        ")",
    );
  }
  lines.push(
    "    }",
    "}",
    "",
    "/// Resolve the entire CSS context without parsing documents on a frame.",
    "pub fn theme_defaults(surface:ThemeSurface,dark:bool,density:str,contrast:u64) -> ThemeDefaults {",
    "    let paint=theme_paint(surface,dark)",
    "    let lines=css_hairlines(contrast)",
    "    paint.apply_hairlines(lines)",
    "    ThemeDefaults {paint:move paint,effects:theme_effects(surface,dark),metrics:theme_metrics(surface,density),lines}",
    "}",
    "",
    "pub fn ThemePaint.apply_hairlines(mut p:ThemePaint,lines:(f64,f64,f64)) {",
    "    let (soft,regular,strong)=lines",
    "    let ink=(p.foreground>>8)<<8",
    "    p.hairline_soft=ink|((soft*255.0/100.0)+0.5).to_u32()",
    "    p.hairline=ink|((regular*255.0/100.0)+0.5).to_u32()",
    "    p.hairline_strong=ink|((strong*255.0/100.0)+0.5).to_u32()",
    "}",
    "",
  );
  const responsive = [...Object.keys(metrics), ...Object.keys(types)].filter(responsiveControl);
  lines.push(
    "/// Select the measured form controls without changing the enclosing shell.",
    "pub fn control_metrics(surface:ThemeSurface,width:f32,density:str) -> ThemeMetrics {",
    "    let m=theme_metrics(surface,density)",
    "    if width>=768.0 {return m}",
    "    if width>=640.0 {",
    ...responsive.map((k) => "        m." + k + "=m.medium_" + k),
    "    } else if surface!=.MobilePwa {",
    ...responsive.map((k) => "        m." + k + "=m.narrow_" + k),
    "    }",
    "    m",
    "}",
    "",
  );
  const shadows = unique(rows.map((row) => row.effects));
  for (const [i, effect] of shadows.items.entries()) {
    lines.push("priv fn css_effects_" + i + "() -> ThemeEffects {", "    ThemeEffects {");
    for (const [role, item] of Object.entries(effect)) {
      lines.push(
        "        " +
          role +
          ":ThemeShadow {dy:" +
          float(item.dy) +
          ",blur:" +
          float(item.blur) +
          ",alpha:" +
          float(item.alpha) +
          "}",
      );
    }
    lines.push("    }", "}", "");
  }
  lines.push(
    "pub fn theme_effects(surface:ThemeSurface,dark:bool) -> ThemeEffects {",
    "    match surface {",
  );
  for (const [idx, display] of displays.entries()) {
    const [dark, light] = shadows.index.slice(idx * 2, idx * 2 + 2);
    lines.push(
      "        ." +
        display +
        "=>if dark {css_effects_" +
        dark +
        "()} else {css_effects_" +
        light +
        "()}",
    );
  }
  lines.push("    }", "}", "");
  const { avatars, series } = rows[0];
  lines.push(
    "pub fn profile_avatar_palette() -> Vec<str> {",
    "    [" + avatars.map(([key]) => JSON.stringify(key)).join(",") + "]",
    "}",
    "",
    "pub fn avatar_ink(key:str) -> Option<u32> {",
    "    match key {",
    ...avatars.map(([key, v]) => "        " + JSON.stringify(key) + "=>.Some(" + packed(v) + ")"),
    "        _=>.None",
    "    }",
    "}",
    "",
    "pub fn series_ink(index:u64) -> Option<u32> {",
    "    match index {",
    ...series.map((v, i) => "        " + i + "=>.Some(" + packed(v) + ")"),
    "        _=>.None",
    "    }",
    "}",
    "",
  );
  return lines.join("\n");
}

// The boot document cannot call Wasm until the module has loaded. Generate
// its small initial palette from the same capture, including browser width.
export function bootStyles(rows) {
  const lines = ["/* Generated by extract-theme-tokens.mjs. Do not edit by hand. */"];
  for (const { display, theme, color, contrast, containers, edge, popoverFilter } of rows) {
    if (display === "Electron") continue;
    const compact = display === "MobilePwa";
    const indent = compact ? "  " : "";
    if (compact) lines.push("@media (width < 768px) {");
    lines.push(indent + (theme === "dark" ? ":root" : ":root.light") + " {");
    for (const key of ["content-background", "foreground", "field-placeholder", "syntax-text"]) {
      lines.push(indent + "  --" + key + ": #" + color[key].slice(0, 6) + ";");
    }
    lines.push(indent + "  --search-placeholder: #" + color["search-placeholder"] + ";");
    lines.push(indent + "  --popover-filter: " + popoverFilter + ";");
    const names = ["hairline-soft", "hairline", "hairline-strong"];
    for (const [i, alpha] of contrast[20].entries()) {
      lines.push(
        indent +
          "  --" +
          names[i] +
          ": color-mix(in oklab, var(--foreground) " +
          alpha / 10 +
          "%, transparent);",
      );
    }
    if (compact) {
      const gradient = /^linear-gradient\((.*)\)$/u.exec(edge.background);
      assert.ok(gradient, "Expected the compact header's linear gradient");
      const stops = gradient[1].split(/, (?=[a-z]+\()/u);
      lines.push(
        indent + "  --floating-contact: " + edge.shadows[0] + ";",
        indent + "  --floating-ambient: " + edge.shadows[1] + ";",
        indent + "  --home-edge: linear-gradient(",
        ...stops.map((stop, i) => indent + "    " + stop + (i + 1 < stops.length ? "," : "")),
        indent + "  );",
        indent + "  --home-edge-blur: " + edge.filter + ";",
        indent + "  --home-edge-mask: " + edge.mask + ";",
        indent + "  --home-bar: " + edge.header + "px;",
        indent + "  --home-edge-extension: " + edge.extension + "px;",
      );
    }
    const type = containers.default.types;
    for (const key of [
      "text_xs",
      "text_sm",
      "text_base",
      "form_area",
      "form_search",
      "form_input",
    ]) {
      const prefix = indent + "  --" + ident(key).replaceAll("_", "-");
      lines.push(prefix + ": " + type[key].size + "px;");
      lines.push(prefix + "--line-height: " + type[key].line_height + "px;");
    }
    lines.push(indent + "}");
    if (compact) {
      lines.push("}");
      lines.push(
        "@media (640px <= width < 768px) {",
        theme === "dark" ? "  :root {" : "  :root.light {",
      );
      for (const key of ["form_area", "form_search", "form_input"]) {
        const prefix = "    --" + ident(key).replaceAll("_", "-");
        const mid = type["medium_" + key];
        lines.push(prefix + ": " + mid.size + "px;");
        lines.push(prefix + "--line-height: " + mid.line_height + "px;");
      }
      lines.push("  }", "}");
    }
  }
  return lines.join("\n") + "\n";
}

async function main(mode) {
  assert.ok(["--write", "--check"].includes(mode), "Expected --write or --check");
  const rows = await collectRendererTokens();
  const web = join(bloodRoot, "packages", "app_web", "browser", "theme-defaults.css");
  for (const [path, next] of [
    [target, bloodSource(rows)],
    [web, bootStyles(rows)],
  ]) {
    if (mode === "--write") await writeFile(path, next);
    else if ((await readFile(path, "utf8")) !== next)
      throw Error(
        "Stale CSS tokens in " +
          path +
          ". Run node blood/scripts/extract-theme-tokens.mjs --write.",
      );
  }
  console.log(
    "Theme tokens",
    mode,
    rows.length,
    "contexts,",
    densities.length,
    "densities,",
    rows[0].contrast.length,
    "contrast steps,",
    Object.keys(rows[0].color).length,
    "colors",
  );
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]))
  await main(process.argv[2] ?? "--check");
