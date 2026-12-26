import { writeFile } from "node:fs/promises";

// Capture the same interactive surface a user can reach. ui.web's semantics()
// owns transparent DOM controls over the painted canvas, including dialogs.
export async function captureControls(page, image, reference) {
  const snapshot = await page.evaluate((react) => {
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
    const scope = react ? [document.body] : document.querySelectorAll("#access, #access-overlay");
    for (const root of scope) {
      for (const el of root.querySelectorAll(
        'button, input, select, textarea, a[href], [role], [contenteditable="true"]',
      )) {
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
        const text = read(el.innerText);
        const ids = read(el.getAttribute("aria-labelledby")).split(" ");
        const heading = ids.map((id) => document.getElementById(id)?.textContent).join(" ");
        // Never capture field values, link targets, or hidden attributes.
        const label =
          read(heading) || read(el.ariaLabel) || text || read(el.placeholder) || read(el.title);
        controls.push({ role, label, text, ...rectOf(rect) });
      }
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
    return { controls, layout };
  }, reference);
  await writeFile(
    image.replace(/\.png$/u, ".json"),
    JSON.stringify(snapshot.controls, null, 2) + "\n",
  );
  if (reference)
    await writeFile(
      image.replace(/\.png$/u, ".layout.json"),
      JSON.stringify(snapshot.layout, null, 2) + "\n",
    );
}
