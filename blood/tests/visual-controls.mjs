import { writeFile } from "node:fs/promises";

// Capture the same interactive surface a user can reach. ui.web's semantics()
// owns transparent DOM controls over the painted canvas, including dialogs.
export async function captureControls(page, image, reference) {
  const snapshot = await page.evaluate(async (react) => {
    const isOnscreen = (rect) =>
      rect.width > 0 &&
      rect.height > 0 &&
      rect.right > 0 &&
      rect.bottom > 0 &&
      rect.left < innerWidth &&
      rect.top < innerHeight;
    const rectOf = ({ x, y, width, height }) => ({ x, y, w: width, h: height });
    const read = (t) => (t ?? "").trim().replace(/\s+/gu, " ");
    const visible = (el) =>
      !el.closest('[inert],[hidden],[aria-hidden="true"]') &&
      el.checkVisibility({ opacityProperty: react, visibilityProperty: true });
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
    const clips = await intersections(elements);
    for (const el of elements) {
      const rect = el.getBoundingClientRect();
      if (!isOnscreen(rect) || !visible(el)) continue;
      const role =
        el.getAttribute("role") ??
        {
          BUTTON: "button",
          INPUT: el.type === "checkbox" ? "checkbox" : "textbox",
          SELECT: "combobox",
          A: "link",
        }[el.tagName] ??
        "textbox";
      if (
        !/^(button|checkbox|textbox|combobox|link|option|menuitem|menuitemradio|menuitemcheckbox|radio|slider|spinbutton|switch|tab|treeitem)$/u.test(
          role,
        )
      )
        continue;
      const text =
        role === "textbox"
          ? ""
          : el.querySelector("number-flow-react")
            ? read(paintedText(el))
            : read(el.innerText);
      const ids = read(el.getAttribute("aria-labelledby")).split(" ");
      const heading = ids.map((id) => document.getElementById(id)?.textContent).join(" ");
      // Never capture field values, link targets, or hidden attributes.
      const label =
        read(heading) || read(el.ariaLabel) || text || read(el.placeholder) || read(el.title);
      raw.push({ role, label, text, ...rectOf(rect) });
      const box = clips.get(el);
      if (!isOnscreen(box)) continue;
      // A HeroUI tooltip can contribute a second, nameless role=button
      // around the same native button. Preserve it in the raw export.
      const child =
        el.tagName !== "BUTTON" && role === "button" && !label && el.querySelector("button");
      if (child && visible(child)) {
        const inner = child.getBoundingClientRect();
        if (["x", "y", "width", "height"].every((key) => Math.abs(inner[key] - rect[key]) < 0.5))
          continue;
      }
      controls.push({ role, label, text, ...rectOf(box) });
    }
    const layout = [];
    if (react) {
      const cursor = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (cursor.nextNode()) {
        const t = cursor.currentNode;
        if (!read(t.data) || !visible(t.parentElement)) continue;
        const range = document.createRange();
        range.selectNodeContents(t);
        const rect = range.getBoundingClientRect();
        if (!isOnscreen(rect)) continue;
        const style = getComputedStyle(t.parentElement);
        layout.push({
          text: read(t.data),
          ...rectOf(rect),
          font: style.font,
          color: style.color,
          lineHeight: style.lineHeight,
          letterSpacing: style.letterSpacing,
        });
      }
    }
    return { controls, layout, raw };
  }, reference);
  await writeFile(
    image.replace(/\.png$/u, ".json"),
    JSON.stringify(snapshot.controls, null, 2) + "\n",
  );
  await writeFile(
    image.replace(/\.png$/u, ".raw.json"),
    JSON.stringify(snapshot.raw, null, 2) + "\n",
  );
  if (reference)
    await writeFile(
      image.replace(/\.png$/u, ".layout.json"),
      JSON.stringify(snapshot.layout, null, 2) + "\n",
    );
}
