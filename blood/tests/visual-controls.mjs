import { rm, writeFile } from "node:fs/promises";

// Capture the same interactive surface a user can reach. ui.web's semantics()
// owns transparent DOM controls over the painted canvas, including dialogs.
// Callers that only need the control tree pass `layout: false`.
export async function captureControls(page, image, reference, { layout: wantsLayout = true } = {}) {
  const collect = async ({ react, withLayout }) => {
    const isOnscreen = (rect) =>
      rect.width > 0 &&
      rect.height > 0 &&
      rect.right > 0 &&
      rect.bottom > 0 &&
      rect.left < innerWidth &&
      rect.top < innerHeight;
    const rectOf = ({ x, y, width, height }) => ({ x, y, w: width, h: height });
    const read = (t) => (t ?? "").trim().replace(/\s+/gu, " ");
    const excluded = (el) => el.closest('[inert],[hidden],[aria-hidden="true"]');
    const visible = (el) =>
      !excluded(el) && el.checkVisibility({ opacityProperty: react, visibilityProperty: true });
    const controls = [];
    const raw = [];
    // Use Chromium's layout clips. A fixed sheet can escape a clipped
    // app root or a zero-height portal, while a transformed ancestor
    // establishes a containing block and clips its fixed descendants.
    const intersections = async (els) => {
      if (!els.length) return new Map();
      return new Promise((resolve) => {
        const rects = new Map();
        const observer = new IntersectionObserver((entries) => {
          for (const entry of entries) rects.set(entry.target, entry.intersectionRect);
          if (rects.size === els.length) {
            observer.disconnect();
            resolve(rects);
          }
        });
        for (const el of els) observer.observe(el);
      });
    };
    // NumberFlow paints digits in a shadow tree. Its formatted string is
    // exposed by ElementInternals. Preserve the visible separators and signs.
    const paintedText = (node) => {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent;
      if (!(node instanceof HTMLElement) || node.classList.contains("sr-only")) return "";
      if (node.localName === "number-flow-react")
        return node._internals?.ariaLabel ?? node.textContent;
      if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return "";
      return Array.from(node.childNodes, paintedText).map(read).filter(Boolean).join(" ");
    };
    // A visible key cap can be deliberately hidden from assistive
    // technology. Keep painted text intact and derive the fallback name
    // independently, using only the text of accessible descendants.
    const childName = (control) => {
      if (!control.querySelector('[aria-hidden="true"]')) return "";
      const nodes = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
      const words = [];
      while (nodes.nextNode()) {
        const node = nodes.currentNode;
        if (node.parentElement.closest("input,textarea,select,script,style,svg")) continue;
        if (visible(node.parentElement)) words.push(read(node.data));
      }
      return words.filter(Boolean).join(" ");
    };
    const scope = react ? [document.body] : document.querySelectorAll("#access, #access-overlay");
    const elements = [
      ...new Set(
        Array.from(scope).flatMap((root) =>
          Array.from(
            root.querySelectorAll(
              'button, input, select, textarea, a[href], [role], [contenteditable="true"]',
            ),
          ).filter((el) => isOnscreen(el.getBoundingClientRect()) && visible(el)),
        ),
      ),
    ];
    // A native input in an accessible 1px wrapper controls its visible
    // HeroUI label or track. Use that surface for clipping and occlusion
    // while keeping the original input geometry in the raw evidence.
    const painted = new Map();
    if (react)
      for (const el of elements) {
        if (!(el instanceof HTMLInputElement)) continue;
        const wrapper = el.parentElement;
        if (!wrapper || getComputedStyle(wrapper).clipPath !== "inset(50%)") continue;
        const target =
          el.role === "switch"
            ? el.closest('label[data-slot="switch-content"]')
            : el.type === "checkbox"
              ? el.closest('label[data-slot="checkbox-content"]')
              : el.type === "range"
                ? el.closest('[data-slot="slider-track"]')
                : null;
        if (target && visible(target)) painted.set(el, target);
      }
    const clips = await intersections([...new Set([...elements, ...painted.values()])]);
    // An opaque utility page can cover an entire mounted workspace.
    // IntersectionObserver only reports clipping. Require the same opaque
    // element ahead of the target at every sample and across its full bounds.
    // Retain transparent, partially visible and non-hit-testable controls.
    const opaque = new WeakMap();
    const solid = (element) => {
      if (opaque.has(element)) return opaque.get(element);
      const style = getComputedStyle(element);
      const color = style.backgroundColor;
      let result =
        /^(?:rgb|oklab|oklch|lab|lch|color)\(/u.test(color) &&
        !color.includes("/") &&
        style.clipPath === "none" &&
        style.maskImage === "none" &&
        style.mixBlendMode === "normal";
      for (let node = element; result && node; node = node.parentElement) {
        const layer = getComputedStyle(node);
        result = layer.opacity === "1" && layer.filter === "none";
      }
      opaque.set(element, result);
      return result;
    };
    const covered = (element, box) => {
      const x = box.left + box.width / 2,
        y = box.top + box.height / 2;
      const stack = document.elementsFromPoint(x, y);
      const index = stack.indexOf(element);
      if (index < 1) return false;
      for (const above of stack.slice(0, index)) {
        if (element.contains(above) || above.contains(element) || !solid(above)) continue;
        const bounds = above.getBoundingClientRect();
        if (
          bounds.left > box.left ||
          bounds.right < box.right ||
          bounds.top > box.top ||
          bounds.bottom < box.bottom
        )
          continue;
        const dx = Math.min(0.5, box.width / 4),
          dy = Math.min(0.5, box.height / 4);
        const points = [box.left + dx, x, box.right - dx].flatMap((cx) =>
          [box.top + dy, y, box.bottom - dy].map((cy) => [cx, cy]),
        );
        if (
          points.every(([cx, cy]) => {
            const hits = document.elementsFromPoint(cx, cy);
            const covering = hits.indexOf(above);
            // Rounded buttons do not participate in hit testing in the
            // corners of their own rectangle. The covering page must still
            // be present there and precede the button wherever it is hit.
            const target = hits.indexOf(element);
            return covering >= 0 && (target < 0 || target > covering);
          })
        )
          return true;
      }
      return false;
    };
    for (const el of elements) {
      const rect = el.getBoundingClientRect();
      if (!isOnscreen(rect) || !visible(el)) continue;
      const role =
        el.getAttribute("role") ??
        {
          BUTTON: "button",
          INPUT: el.type === "range" ? "slider" : el.type === "checkbox" ? "checkbox" : "textbox",
          SELECT: "combobox",
          A: "link",
        }[el.tagName] ??
        "textbox";
      if (
        !/^(button|checkbox|textbox|combobox|link|option|menuitem|menuitemradio|menuitemcheckbox|radio|slider|separator|spinbutton|switch|tab|treeitem)$/u.test(
          role,
        )
      )
        continue;
      // Static separators have no action. Split handles participate in Tab
      // traversal and need both geometry and interaction coverage.
      if (role === "separator" && (el.tabIndex < 0 || !el.hasAttribute("aria-valuenow"))) continue;
      const unfiltered = role === "textbox" ? "" : read(el.innerText);
      const screenOnly = el.querySelector(".sr-only");
      const text =
        role === "textbox"
          ? ""
          : screenOnly || el.querySelector("number-flow-react")
            ? read(paintedText(el))
            : unfiltered;
      const ids = read(el.getAttribute("aria-labelledby")).split(" ");
      const heading = ids.map((id) => document.getElementById(id)?.textContent).join(" ");
      // Never capture field values, link targets, or hidden attributes.
      const label =
        (role === "slider" ? read(el.closest('[data-slot="slider"]')?.ariaLabel) : "") ||
        read(heading) ||
        read(el.ariaLabel) ||
        (role === "checkbox" && painted.has(el) && read(paintedText(painted.get(el)))) ||
        (text && childName(el)) ||
        text ||
        read(el.placeholder) ||
        read(el.title);
      raw.push({
        role,
        label: label || unfiltered,
        text: screenOnly ? unfiltered : text,
        ...rectOf(rect),
      });
      const target = painted.get(el) ?? el;
      const box = clips.get(target);
      if (!isOnscreen(box) || (react && covered(target, box))) continue;
      // A HeroUI tooltip can contribute a second, nameless role=button
      // around the same native button. Preserve it in the raw export.
      const child =
        el.tagName !== "BUTTON" && role === "button" && !label && el.querySelector("button");
      if (child && visible(child)) {
        const inner = child.getBoundingClientRect();
        if (["x", "y", "width", "height"].every((key) => Math.abs(inner[key] - rect[key]) < 0.5))
          continue;
      }
      controls.push({ role, label: label || unfiltered, text, ...rectOf(box) });
    }
    if (!withLayout) return { controls, raw };
    const layout = [];
    const fonts = new Map();
    const nodes = [];
    const add = (run, node) => {
      // A fallback for a different script must not poison the Latin cache.
      const script = run.text.replace(/[\x20-\x7e]/gu, "");
      const key = JSON.stringify([
        run.fontFamily,
        run.fontStyle,
        run.fontWeight,
        run.fontSize,
        run.tabularNums,
        script,
        node?.nodeName,
      ]);
      if (!fonts.has(key)) {
        fonts.set(key, nodes.length);
        nodes.push(node);
      }
      layout.push({ ...run, slot: fonts.get(key) });
    };
    if (!react) {
      if (document.querySelector("#surface") && !window.__bloodTextLayout)
        throw Error("Blood visual capture requires the text layout hook");
      for (const run of window.__bloodTextLayout?.() ?? []) {
        if (isOnscreen(new DOMRect(run.x, run.y, run.w, run.h)))
          add({ ...run, text: read(run.text) }, null);
      }
    }
    const candidates = [];
    if (react) {
      const cursor = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      while (cursor.nextNode()) {
        const node = cursor.currentNode;
        const el = node.parentElement;
        // Monaco's painted lines and gutter can be aria-hidden. The text
        // plane follows paint visibility independently of accessibility.
        if (
          !read(node.data) ||
          el.closest(
            // The composer holds the draft, which Blood redacts too.
            "input,textarea,select,script,style,.sr-only,[hidden],[data-private],[data-sensitive],[data-composer-input-anchor]",
          ) ||
          !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        )
          continue;
        range.selectNodeContents(node);
        const box = range.getBoundingClientRect();
        if (isOnscreen(box)) candidates.push({ el, node, box });
      }
    }
    // Textareas can retain their initial value in a hidden child text node.
    // Read only the current visible field, never password/masked or private data.
    for (const el of document.querySelectorAll("input,textarea")) {
      if (
        !["text", "search", "textarea"].includes(el.type) ||
        excluded(el) ||
        el.closest("[data-private],[data-sensitive],.sr-only") ||
        !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      )
        continue;
      const box = el.getBoundingClientRect();
      if (!isOnscreen(box) || box.width <= 1 || box.height <= 1) continue;
      const identity = [
        el.name,
        el.id,
        el.ariaLabel,
        el.autocomplete,
        el.placeholder,
        el.title,
        ...Array.from(el.ariaLabelledByElements ?? [], (label) => label.textContent),
        ...Array.from(el.labels ?? [], (label) => label.innerText),
      ].join(" ");
      if (
        /password|passcode|passphrase|secret|token|private|api[-_ ]?key|one-time-code|credit.card|cc-|credential|authorization|callback|\bpin\b/iu.test(
          identity,
        ) ||
        (el.value && el.matches("[data-composer]"))
      )
        continue;
      candidates.push({ el, node: el, box });
    }
    const bounds = await intersections([...new Set(candidates.map(({ el }) => el))]);
    for (const { el, node, box } of candidates) {
      const clip = bounds.get(el);
      if (
        !isOnscreen(clip) ||
        box.bottom <= clip.top ||
        box.top >= clip.bottom ||
        box.right <= clip.left ||
        box.left >= clip.right ||
        covered(el, box)
      )
        continue;
      const field = node === el;
      const placeholder = field && !el.value;
      if (placeholder && !el.matches(":placeholder-shown")) continue;
      const style = getComputedStyle(el, placeholder ? "::placeholder" : null);
      if (
        (style.webkitTextSecurity && style.webkitTextSecurity !== "none") ||
        style.opacity === "0" ||
        style.color === "rgba(0, 0, 0, 0)" ||
        style.webkitTextFillColor === "rgba(0, 0, 0, 0)"
      )
        continue;
      const lineHeight = parseFloat(style.lineHeight) || null;
      const metrics = {
        fontFamily: style.fontFamily,
        fontStyle: style.fontStyle,
        fontWeight: Number(style.fontWeight),
        fontSize: parseFloat(style.fontSize),
        lineHeight,
        letterSpacing: parseFloat(style.letterSpacing) || 0,
        tabularNums:
          style.fontVariantNumeric.includes("tabular-nums") ||
          /"tnum"(?!\s+0)/u.test(style.fontFeatureSettings),
      };
      if (el instanceof HTMLTextAreaElement) {
        const pitch = lineHeight ?? metrics.fontSize * 1.2;
        const css = placeholder ? getComputedStyle(el) : style;
        const top = box.top + el.clientTop + parseFloat(css.paddingTop);
        const bottom = box.top + el.clientTop + el.clientHeight - parseFloat(css.paddingBottom);
        let y = top - el.scrollTop;
        const text = el.value || el.placeholder;
        // The shadow editor tallies glyphs over every line, scrolled ones
        // included, so sample each line alone when scripts can differ.
        const painter = /[^\t\n\r -~]/u.test(text) ? null : node;
        for (const line of text.split("\n")) {
          if (y >= Math.min(clip.bottom, bottom)) break;
          if (read(line) && y + pitch > Math.max(clip.top, top))
            add(
              { text: read(line), x: clip.left, y, w: clip.width, h: pitch, ...metrics },
              painter,
            );
          y += pitch;
        }
      } else {
        const text = read(field ? el.value || el.placeholder : node.data);
        if (text) add({ text, ...rectOf(box), ...metrics }, node);
      }
    }
    // CDP needs live node identities. Keep these out of the serialized evidence.
    if (nodes.length) window.__visualFontNodes = nodes;
    return { controls, layout, raw };
  };
  const snapshot = await page.evaluate(collect, { react: reference, withLayout: wantsLayout });
  const sidecar = (kind) => image.replace(/\.png$/u, kind);
  const files = [
    [".json", snapshot.controls],
    [".raw.json", snapshot.raw],
  ];
  if (wantsLayout) {
    await renderedFonts(page, snapshot.layout);
    files.push([".layout.json", snapshot.layout]);
  } else await rm(sidecar(".layout.json"), { force: true });
  await Promise.all(
    files.map(([kind, data]) => writeFile(sidecar(kind), JSON.stringify(data, null, 2) + "\n")),
  );
}

// Runs in the page. Give a run an offscreen node of its own style, either
// because it has no painted node (canvas text) or because `replace` retries one.
function appendSamples({ runs, replace }) {
  for (const run of runs) {
    if (!replace && window.__visualFontNodes[run.slot]) continue;
    if (!window.__visualFontSamples) {
      const holder = document.createElement("div");
      holder.style.cssText =
        "position:fixed;left:-10000px;top:0;pointer-events:none;contain:strict;width:1px;height:1px";
      holder.ariaHidden = "true";
      document.body.append(holder);
      window.__visualFontSamples = holder;
    }
    const el = document.createElement("span");
    Object.assign(el.style, {
      fontFamily: run.fontFamily,
      fontStyle: run.fontStyle,
      fontWeight: run.fontWeight,
      fontSize: run.fontSize + "px",
      whiteSpace: "pre",
    });
    el.textContent = run.text;
    window.__visualFontSamples.append(el);
    window.__visualFontNodes[run.slot] = el.firstChild;
  }
  window.__visualFontSamples?.getBoundingClientRect();
}

// The node left the document between the page walk and this lookup.
const detached = (error) => /could not find node|node with given id/iu.test(error.message);

// Look up one actual painted node per signature. Canvas runs, detached nodes and
// fields with anonymous UA text use an offscreen sample of the same style.
async function renderedFonts(page, layout) {
  if (!layout.length) return;
  let session;
  try {
    session = await page.context().newCDPSession(page);
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    await session.send("DOM.getDocument", { depth: 0 });
    const lookup = async (slot) => {
      const { result } = await session.send("Runtime.evaluate", {
        expression: `window.__visualFontNodes[${slot}]`,
      });
      if (!result.objectId) return null;
      const { nodeId } = await session.send("DOM.requestNode", { objectId: result.objectId });
      if (!nodeId) return null;
      // Chromium paints a textarea inside a user-agent shadow div.
      let target = nodeId;
      if (result.description?.startsWith("textarea")) {
        const { node } = await session.send("DOM.describeNode", { nodeId, depth: 2, pierce: true });
        const editor = node.shadowRoots?.[0]?.children?.at(-1);
        if (editor) {
          const { nodeIds } = await session.send("DOM.pushNodesByBackendIdsToFrontend", {
            backendNodeIds: [editor.backendNodeId],
          });
          target = nodeIds[0] || nodeId;
        }
      }
      const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId: target });
      return fonts.sort((a, b) => b.glyphCount - a.glyphCount)[0]?.familyName;
    };
    const samples = [...new Map(layout.map((run) => [run.slot, run])).values()];
    await page.evaluate(appendSamples, { runs: samples, replace: false });
    const families = [];
    await Promise.all(
      samples.map(async ({ slot }) => {
        families[slot] = await lookup(slot).catch((error) => {
          if (!detached(error)) throw error;
        });
      }),
    );
    const missing = samples.filter((run) => !families[run.slot]);
    if (missing.length) {
      await page.evaluate(appendSamples, { runs: missing, replace: true });
      await Promise.all(
        missing.map(async ({ slot }) => {
          families[slot] = await lookup(slot);
        }),
      );
    }
    for (const run of layout) {
      run.renderedFamily = families[run.slot];
      if (!run.renderedFamily) throw Error("No rasterized family for " + run.fontFamily);
      delete run.slot;
    }
  } finally {
    // Neither cleanup may strand the other or replace the capture's own error.
    await session?.detach().catch(() => {});
    await page
      .evaluate(() => {
        window.__visualFontSamples?.remove();
        delete window.__visualFontSamples;
        delete window.__visualFontNodes;
      })
      .catch(() => {});
  }
}

// A background pane can expose a button called Terminal, Git or Search
// even while the settings layer prevents the user from clicking it.
export function settingsDestination(page, label, compact) {
  const menu = compact
    ? page.locator(".m-settings-group .m-more-list")
    : page.locator('div:has(> div > label[data-poracode-find-scope="settings"])');
  return menu
    .getByText(label, { exact: true })
    .or(menu.getByRole("button", { name: label, exact: true }))
    .filter({ visible: true })
    .first();
}

// A long comparison can cross the host quota window and reconnect. Wait
// for the reference's transient connection and dev-only updater messages
// again at shutter time. Other notifications remain part of the evidence.
export async function settleReference(page) {
  const ambient = page.locator(".lc-toast").filter({
    has: page.getByText(
      /^(?:Connected|Update error: Update checks are not available in development mode\.)$/u,
    ),
  });
  await ambient.first().waitFor({ state: "hidden", timeout: 7000 });
}

export async function reachSettingsDestination(page, destination, viewport) {
  const compact = viewport.width < 768;
  if (!compact) {
    // Only visible Blood controls enter the semantic tree. Reach
    // lower sections through the real scrolling sidebar.
    await page
      .getByRole("textbox", { name: "Search settings", exact: true })
      .waitFor({ timeout: 7000 });
  }
  if (await destination.isVisible()) return;
  await page.mouse.move(compact ? viewport.width * 0.6 : 120, viewport.height * 0.7);
  // A reused client can still be scrolled to the bottom of the previous
  // Settings visit. The canvas only projects visible controls. Walk from
  // the top, with overlap between viewport stops, until the end of the rail.
  async function scroll(delta) {
    await page.mouse.wheel(0, delta);
    return page.evaluate(
      async (width) => {
        let previous,
          unchanged = 0;
        for (let frame = 0; frame < 60; frame++) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const visible = [];
          for (const node of document.querySelectorAll("button,[role=button]")) {
            const box = node.getBoundingClientRect();
            if (!box.height || box.x >= width || box.bottom <= 0 || box.y >= innerHeight) continue;
            visible.push([node.ariaLabel, Math.round(box.y), Math.round(box.height)]);
          }
          const current = JSON.stringify(visible);
          unchanged = current === previous ? unchanged + 1 : 0;
          previous = current;
          if (unchanged >= 3) return current;
        }
        throw Error("Settings controls did not settle after scrolling");
      },
      compact ? viewport.width : Math.min(350, viewport.width / 2),
    );
  }
  const prior = await scroll(-10000);
  const seen = new Set([prior]);
  while (!(await destination.isVisible())) {
    const next = await scroll(Math.max(100, viewport.height * 0.52));
    if (seen.has(next)) break;
    seen.add(next);
  }
}
