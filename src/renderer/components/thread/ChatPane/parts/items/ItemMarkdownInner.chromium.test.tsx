import { cleanup, fireEvent } from "@testing-library/react";
import type { CSSProperties } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { contrastRatio, toHex } from "@/renderer/theme/colorMath";
import { readCssRgba } from "@/renderer/testUtils/cssColor";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { ChatPaneActionsContext } from "../../chatPaneActionsContext";
import ItemMarkdownInner from "./ItemMarkdownInner";

const html = document.documentElement;
const LONG_TOKEN = "x".repeat(240);
const BODY = `  indented start\n    deeper indent\n${LONG_TOKEN}`;
const FENCE = `Before.\n\n\`\`\`markdown\n${BODY}\n\`\`\`\n\nAfter.`;

beforeEach(() => {
  html.classList.remove("light", "dark");
  html.classList.add("dark");
  html.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  html.classList.remove("light", "dark");
  html.removeAttribute("data-theme");
  html.removeAttribute("data-theme-preset");
  html.style.removeProperty("--content-surface-fill");
  html.style.removeProperty("--foreground");
});

async function setViewport(width: number) {
  const { page } = (await import("vitest/browser")) as unknown as {
    page: { viewport: (width: number, height: number) => Promise<void> };
  };
  await page.viewport(width, 700);
}

async function browserInput() {
  return (await import("vitest/browser")) as unknown as {
    userEvent: { keyboard: (keys: string) => Promise<void> };
  };
}

function renderFence(markdown: string) {
  const { container } = renderWithI18n(
    <div
      style={
        {
          width: 300,
          "--lc-chat-font-size": "14px",
        } as CSSProperties
      }
    >
      <ItemMarkdownInner text={markdown} />
    </div>,
  );
  return container;
}

function fenceParts(container: HTMLElement, index = 0) {
  const host = container.querySelector<HTMLElement>(".lc-chat-markdown");
  const surface = host?.querySelectorAll<HTMLElement>(".lc-chat-code-fence")[index];
  const toolbar = surface?.querySelector<HTMLElement>(".lc-chat-code-fence-toolbar");
  const viewport = surface?.querySelector<HTMLElement>(".lc-chat-code-fence-viewport");
  const toggle = toolbar?.querySelector<HTMLButtonElement>('button[aria-label="Wrap lines"]');
  const copy = toolbar?.querySelector<HTMLButtonElement>('button[aria-label="Copy code"]');
  const pre = viewport?.querySelector("pre");
  if (!host || !surface || !toolbar || !viewport || !toggle || !copy || !pre) {
    throw new Error("Missing fence host, surface, toolbar, viewport, toggle, copy, or pre");
  }
  return { host, surface, toolbar, viewport, toggle, copy, pre };
}

function colorHex(css: string) {
  const [red, green, blue, alpha] = readCssRgba(css);
  expect(alpha).toBe(255);
  return toHex([red, green, blue]);
}

function lineBoxCount(element: Element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  return new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size;
}

async function expectHighlightedFence(container: HTMLElement) {
  await vi.waitFor(
    () => {
      expect(container.querySelector(".lc-shiki pre")).not.toBeNull();
    },
    { timeout: 20_000 },
  );
}

function expectVisibleToolbar(container: HTMLElement, index = 0) {
  const { surface, toolbar, viewport, toggle, copy } = fenceParts(container, index);
  const surfaceRect = surface.getBoundingClientRect();
  const toolbarRect = toolbar.getBoundingClientRect();
  const viewportRect = viewport.getBoundingClientRect();
  const style = getComputedStyle(toolbar);
  expect(style.position).toBe("absolute");
  expect(style.visibility).toBe("visible");
  expect(style.opacity).toBe("1");
  // Opaque, so code scrolled beneath the controls cannot show through.
  expect(readCssRgba(style.backgroundColor)[3]).toBe(255);
  expect(toolbarRect.width).toBeGreaterThan(0);
  expect(toolbarRect.height).toBeGreaterThan(0);
  // No reserved header row: the body starts at the card's top edge and the
  // controls float over its top-right corner, inside the card.
  expect(Math.abs(viewportRect.top - surfaceRect.top)).toBeLessThanOrEqual(1.5);
  expect(toolbarRect.top).toBeGreaterThanOrEqual(surfaceRect.top - 0.5);
  expect(toolbarRect.top - surfaceRect.top).toBeLessThanOrEqual(1.5);
  expect(toolbarRect.top).toBeLessThan(viewportRect.bottom);
  expect(toolbarRect.bottom).toBeLessThanOrEqual(viewportRect.bottom + 0.5);
  // Flush with the card's right edge (inside its 1px hairline), so scrolled
  // code cannot peek out between the controls and the edge.
  expect(toolbarRect.right).toBeLessThanOrEqual(surfaceRect.right + 0.5);
  expect(surfaceRect.right - toolbarRect.right).toBeLessThanOrEqual(1.5);
  // Right-aligned: the copy control ends at the toolbar's right edge.
  expect(copy.getBoundingClientRect().right).toBeLessThanOrEqual(toolbarRect.right + 0.5);
  expect(toolbarRect.right - copy.getBoundingClientRect().right).toBeLessThan(12);
  expect(toggle.getBoundingClientRect().height).toBe(copy.getBoundingClientRect().height);
}

function expectWrappedFence(container: HTMLElement, index = 0) {
  const { host, surface, viewport, toggle, pre } = fenceParts(container, index);
  expect(surface.classList.contains("content-surface")).toBe(true);
  expect(toggle.getAttribute("aria-label")).toBe("Wrap lines");
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  expect(toggle.classList.contains("bg-default")).toBe(true);
  expect(toggle.classList.contains("text-foreground")).toBe(true);
  expect(toggle.classList.contains("text-muted")).toBe(false);
  expect(surface.dataset.wrap).toBe("true");
  expect(viewport.hasAttribute("tabindex")).toBe(false);
  expect(viewport.getAttribute("role")).toBeNull();
  expect(viewport.getAttribute("aria-label")).toBeNull();
  expectVisibleToolbar(container, index);
  for (const [label, element] of [
    ["host", host],
    ["surface", surface],
    ["viewport", viewport],
    ["pre", pre],
  ] as const) {
    expect(element.scrollWidth, `${label} scrollWidth`).toBeLessThanOrEqual(element.clientWidth);
  }
  // Three source lines; the long token must wrap into additional line boxes.
  expect(lineBoxCount(pre), "wrapped line boxes").toBeGreaterThan(3);
}

async function expectUnwrappedFence(container: HTMLElement, index = 0) {
  const { host, surface, viewport, toggle, pre } = fenceParts(container, index);
  // The overflowing body becomes a focusable region once it is measured.
  await vi.waitFor(() => expect(viewport.getAttribute("tabindex")).toBe("0"));
  expect(toggle.getAttribute("aria-label")).toBe("Wrap lines");
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(toggle.classList.contains("bg-default")).toBe(false);
  expect(toggle.classList.contains("text-muted")).toBe(true);
  expect(surface.dataset.wrap).toBe("false");
  expect(viewport.getAttribute("tabindex")).toBe("0");
  expect(viewport.getAttribute("role")).toBe("region");
  expect(viewport.getAttribute("aria-label")).toBe("Scrollable code block");
  expectVisibleToolbar(container, index);
  expect(getComputedStyle(pre).whiteSpace).toBe("pre");
  expect(getComputedStyle(pre).overflowWrap).toBe("normal");
  // The fence body does not become its own nested scroller.
  expect(getComputedStyle(pre).overflowX).toBe("visible");
  const code = pre.querySelector("code");
  expect(getComputedStyle(code ?? pre).whiteSpace).toBe("pre");
  // The fence body alone scrolls; its card, host, and the page stay fixed.
  expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);
  expect(surface.scrollWidth).toBeLessThanOrEqual(surface.clientWidth);
  expect(host.scrollWidth).toBeLessThanOrEqual(host.clientWidth);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(html.clientWidth);
}

it.each([
  { name: "text", info: "text" },
  { name: "bare", info: "" },
])("wraps a $name fence on request without overflowing its shared surface", async ({ info }) => {
  await setViewport(390);
  await document.fonts.ready;
  const container = renderFence(`Before.\n\n\`\`\`${info}\n${BODY}\n\`\`\`\n\nAfter.`);

  expect(container.querySelectorAll(".lc-chat-code-fence")).toHaveLength(1);
  await expectUnwrappedFence(container);
  fireEvent.click(fenceParts(container).toggle);
  expectWrappedFence(container);
});

it("wraps a highlighted markdown fence on request without overflowing its shared surface", async () => {
  await setViewport(390);
  await document.fonts.ready;
  const container = renderFence(FENCE);
  await expectHighlightedFence(container);

  expect(container.querySelectorAll(".lc-chat-code-fence")).toHaveLength(1);
  await expectUnwrappedFence(container);
  fireEvent.click(fenceParts(container).toggle);
  expectWrappedFence(container);
}, 30_000);

it.each([
  { name: "bare", info: "" },
  { name: "text", info: "text" },
  { name: "unknown", info: "not-a-language" },
  { name: "highlighted markdown", info: "markdown", highlighted: true },
])(
  "scrolls a $name fence in its own viewport by default",
  async ({ info, highlighted }) => {
    await setViewport(390);
    await document.fonts.ready;
    const container = renderFence(`Before.\n\n\`\`\`${info}\n${BODY}\n\`\`\`\n\nAfter.`);
    if (highlighted) await expectHighlightedFence(container);

    const { host, viewport, toggle, pre } = fenceParts(container);
    await expectUnwrappedFence(container);
    expect(pre.textContent).toContain("  indented start");
    expect(pre.textContent).toContain("    deeper indent");

    const controlLeft = toggle.getBoundingClientRect().left;
    viewport.scrollLeft = 60;
    await vi.waitFor(() => expect(viewport.scrollLeft).toBeGreaterThan(0));
    expect(toggle.getBoundingClientRect().left).toBe(controlLeft);
    expect(html.scrollLeft).toBe(0);
    expect(host.scrollWidth).toBeLessThanOrEqual(host.clientWidth);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(viewport.scrollLeft).toBe(0);
    expectWrappedFence(container);

    fireEvent.click(toggle);
    await expectUnwrappedFence(container);
  },
  30_000,
);

it("keeps sibling fences independent and resets scroll when wrapping again", async () => {
  await setViewport(390);
  await document.fonts.ready;
  const container = renderFence(
    `\`\`\`text\n  first fence\n${LONG_TOKEN}\n\`\`\`\n\n\`\`\`markdown\n  second fence\n${LONG_TOKEN}\n\`\`\``,
  );
  await expectHighlightedFence(container);

  const first = fenceParts(container, 0);
  const second = fenceParts(container, 1);
  await expectUnwrappedFence(container, 0);
  await expectUnwrappedFence(container, 1);

  second.viewport.scrollLeft = 80;
  await vi.waitFor(() => expect(second.viewport.scrollLeft).toBeGreaterThan(0));

  fireEvent.click(first.toggle);
  expectWrappedFence(container, 0);
  await expectUnwrappedFence(container, 1);
  expect(second.toggle.getAttribute("aria-pressed")).toBe("false");
  expect(second.viewport.scrollLeft).toBeGreaterThan(0);
  expect(first.viewport.scrollLeft).toBe(0);

  fireEvent.click(second.toggle);
  expect(second.toggle.getAttribute("aria-pressed")).toBe("true");
  expect(second.viewport.scrollLeft).toBe(0);
  expectWrappedFence(container, 0);
  expectWrappedFence(container, 1);
}, 30_000);

it("toggles wrapping from the keyboard", async () => {
  await setViewport(390);
  await document.fonts.ready;
  const container = renderFence(`\`\`\`text\n${BODY}\n\`\`\``);
  const { toggle } = fenceParts(container);
  const { userEvent } = await browserInput();

  toggle.focus();
  expect(document.activeElement).toBe(toggle);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("true"));
  await userEvent.keyboard(" ");
  await vi.waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("false"));
});

it("natively scrolls an unwrapped fence right then left from its focusable region", async () => {
  await setViewport(390);
  await document.fonts.ready;
  const container = renderFence(`\`\`\`text\n${BODY}\n\`\`\``);
  const { viewport, toggle } = fenceParts(container);
  const { userEvent } = await browserInput();

  await expectUnwrappedFence(container);
  viewport.focus();
  expect(document.activeElement).toBe(viewport);
  expect(viewport.scrollLeft).toBe(0);

  const trustedKeys: string[] = [];
  const recordTrustedKey = (event: KeyboardEvent) => {
    if (event.isTrusted && event.key.startsWith("Arrow")) trustedKeys.push(event.key);
  };
  // Arrow scrolling animates. A positive first frame is not the destination,
  // and Chromium can coalesce the opposite key into the unfinished scroll.
  const onScrollEnd = vi.fn<() => void>();
  viewport.addEventListener("keydown", recordTrustedKey);
  viewport.addEventListener("scrollend", onScrollEnd);
  try {
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => expect(onScrollEnd).toHaveBeenCalledOnce());
    const scrolledRight = viewport.scrollLeft;
    expect(scrolledRight).toBeGreaterThan(0);
    onScrollEnd.mockClear();
    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => expect(onScrollEnd).toHaveBeenCalledOnce());
    expect(viewport.scrollLeft).toBeLessThan(scrolledRight);
  } finally {
    viewport.removeEventListener("scrollend", onScrollEnd);
    viewport.removeEventListener("keydown", recordTrustedKey);
  }
  expect(trustedKeys).toEqual(["ArrowRight", "ArrowLeft"]);

  fireEvent.click(toggle);
  expectWrappedFence(container);
  expect(viewport.scrollLeft).toBe(0);
});

it.each([390, 900])("keeps the controls visible over the body at %ipx", async (width) => {
  await setViewport(width);
  await document.fonts.ready;
  const container = renderFence(`\`\`\`text\n${BODY}\n\`\`\``);

  expect(container.querySelector(".lc-chat-code-fence-toolbar")).not.toBeNull();
  expectVisibleToolbar(container);
  fireEvent.click(fenceParts(container).toggle);
  expectWrappedFence(container);
  expectVisibleToolbar(container);
});

function expectNoCodeUnderToolbar(container: HTMLElement) {
  const { toolbar, pre } = fenceParts(container);
  const toolbarRect = toolbar.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(pre);
  const besideToolbar = Array.from(range.getClientRects()).filter(
    (rect) => rect.width > 0 && rect.top < toolbarRect.bottom - 1,
  );
  expect(besideToolbar.length).toBeGreaterThan(0);
  for (const rect of besideToolbar) {
    expect(rect.right).toBeLessThanOrEqual(toolbarRect.left + 0.5);
  }
}

it.each([
  { name: "plain", info: "text" },
  { name: "highlighted", info: "markdown", highlighted: true },
])(
  "keeps a long first line of a $name fence reachable beside the controls",
  async ({ info, highlighted }) => {
    await setViewport(390);
    await document.fonts.ready;
    const container = renderFence(`\`\`\`${info}\n${LONG_TOKEN}\nshort\n\`\`\``);
    if (highlighted) await expectHighlightedFence(container);
    const { viewport, toggle } = fenceParts(container);

    // Unwrapped: scrolled fully right, the line's end clears the controls.
    await expectUnwrappedFence(container);
    viewport.scrollLeft = viewport.scrollWidth;
    await vi.waitFor(() => expect(viewport.scrollLeft).toBeGreaterThan(0));
    expectNoCodeUnderToolbar(container);

    // Wrapped: lines beside the controls wrap before reaching them.
    fireEvent.click(toggle);
    expectWrappedFence(container);
    expectNoCodeUnderToolbar(container);
  },
  30_000,
);

it("holds the overlaid controls inside a one-line fence", async () => {
  await setViewport(390);
  await document.fonts.ready;
  const container = renderFence("```text\nls\n```");

  const { toolbar, viewport } = fenceParts(container);
  // Nothing to scroll: no tab stop and no region landmark.
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(viewport.hasAttribute("tabindex")).toBe(false);
  expect(viewport.getAttribute("role")).toBeNull();
  expect(viewport.getBoundingClientRect().height).toBeGreaterThanOrEqual(
    toolbar.getBoundingClientRect().height,
  );
  expectVisibleToolbar(container);
});

it.each([
  { name: "plain", info: "text", compact: true },
  { name: "highlighted", info: "ts", compact: true },
  { name: "desktop", info: "text", compact: false },
])(
  "centers both actions on a short $name line without clipping",
  async ({ info, compact }) => {
    await setViewport(compact ? 390 : 900);
    await document.fonts.ready;
    const previous = html.getAttribute("data-compact-layout");
    html.toggleAttribute("data-compact-layout", compact);
    try {
      const container = renderFence(["```" + info, "const n = 1", "```"].join("\n"));
      if (info === "ts") await expectHighlightedFence(container);
      const size = compact || matchMedia("(pointer: coarse)").matches ? 44 : 24;
      for (const wrap of [false, true]) {
        const { pre, viewport, toggle, copy } = fenceParts(container);
        if (wrap) fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-pressed")).toBe(String(wrap));
        expectVisibleToolbar(container);
        const range = document.createRange();
        range.selectNodeContents(pre);
        const line = range.getBoundingClientRect();
        expect(line.width).toBeGreaterThan(0);
        expect(lineBoxCount(pre)).toBe(1);
        expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
        for (const action of [toggle, copy]) {
          const bounds = action.getBoundingClientRect();
          const icon = action.querySelector("svg")!.getBoundingClientRect();
          expect(bounds.width).toBeGreaterThanOrEqual(size);
          expect(bounds.height).toBeGreaterThanOrEqual(size);
          expect(
            Math.abs(icon.y + icon.height / 2 - (line.y + line.height / 2)),
          ).toBeLessThanOrEqual(1);
          expect(
            action.contains(
              document.elementFromPoint(icon.x + icon.width / 2, icon.y + icon.height / 2),
            ),
          ).toBe(true);
        }
      }
    } finally {
      if (previous === null) html.removeAttribute("data-compact-layout");
      else html.setAttribute("data-compact-layout", previous);
    }
  },
  30_000,
);

it("gives compact wrapped lines the full width below the toolbar", async () => {
  await setViewport(390);
  await document.fonts.ready;
  const previous = html.getAttribute("data-compact-layout");
  html.setAttribute("data-compact-layout", "");
  try {
    const container = renderFence(["```text", LONG_TOKEN, "```"].join("\n"));
    const { toggle, pre, toolbar } = fenceParts(container);
    fireEvent.click(toggle);
    expectVisibleToolbar(container);
    expectNoCodeUnderToolbar(container);
    const range = document.createRange();
    range.selectNodeContents(pre);
    const actions = toolbar.getBoundingClientRect();
    const below = Array.from(range.getClientRects()).filter((rect) => rect.top > actions.bottom);
    expect(below.some((rect) => rect.right > actions.left + 44)).toBe(true);
  } finally {
    if (previous === null) html.removeAttribute("data-compact-layout");
    else html.setAttribute("data-compact-layout", previous);
  }
});

it("clamps only the highlighted body in a custom dark palette with a #707070 panel", async () => {
  await setViewport(390);
  html.dataset.themePreset = "custom:washed";
  html.style.setProperty("--content-surface-fill", "#707070");
  const container = renderFence("```markdown\n# Heading\n\n    indented\n\nbody\n```");
  await expectHighlightedFence(container);

  const { surface, viewport } = fenceParts(container);
  expect(surface.classList.contains("content-surface")).toBe(true);
  const surfaceBackground = colorHex(getComputedStyle(surface).backgroundColor);
  const bodyBackground = colorHex(getComputedStyle(viewport).backgroundColor);
  const heading = Array.from(viewport.querySelectorAll<HTMLElement>("span")).find(
    (span) => span.childElementCount === 0 && span.textContent?.includes("Heading"),
  );
  if (!heading) throw new Error("Missing highlighted heading token");
  const headingColor = colorHex(getComputedStyle(heading).color);

  // The raw palette panel is the regression: it cannot carry the fixed
  // syntax colors. Only the code body (and the controls floating over it) is
  // clamped; the card keeps the authored fill, and the actual heading token
  // stays readable.
  expect(surfaceBackground).toBe("#707070");
  expect(bodyBackground).not.toBe("#707070");
  expect(colorHex(getComputedStyle(fenceParts(container).toolbar).backgroundColor)).toBe(
    bodyBackground,
  );
  expect(contrastRatio(headingColor, "#707070")).toBeLessThan(4.5);
  expect(contrastRatio(headingColor, bodyBackground)).toBeGreaterThanOrEqual(4.5);

  // Darker custom fills keep their authored body fill.
  html.style.setProperty("--content-surface-fill", "#101010");
  expect(colorHex(getComputedStyle(surface).backgroundColor)).toBe("#101010");
  expect(colorHex(getComputedStyle(viewport).backgroundColor)).toBe("#101010");
  // Built-in presets skip the clamp entirely.
  html.style.setProperty("--content-surface-fill", "#707070");
  html.dataset.themePreset = "default";
  expect(colorHex(getComputedStyle(surface).backgroundColor)).toBe("#707070");
  expect(readCssRgba(getComputedStyle(viewport).backgroundColor)[3]).toBe(0);

  // Light custom panels get the opposite clamp on the body only.
  html.classList.remove("dark");
  html.classList.add("light");
  html.dataset.theme = "light";
  html.dataset.themePreset = "custom:washed";
  html.style.setProperty("--content-surface-fill", "#c8c8c8");
  const lightSurface = colorHex(getComputedStyle(surface).backgroundColor);
  const lightBody = colorHex(getComputedStyle(viewport).backgroundColor);
  expect(lightSurface).toBe("#c8c8c8");
  expect(lightBody).not.toBe("#c8c8c8");
  expect(readCssRgba(lightBody)[0]).toBeGreaterThan(readCssRgba("#c8c8c8")[0]!);
  html.style.setProperty("--content-surface-fill", "#f5f5f5");
  expect(colorHex(getComputedStyle(surface).backgroundColor)).toBe("#f5f5f5");
  expect(colorHex(getComputedStyle(viewport).backgroundColor)).toBe("#f5f5f5");
}, 30_000);

it("clamps a custom-palette code body only once highlighted markup exists", async () => {
  await setViewport(390);
  html.dataset.themePreset = "custom:washed";
  html.style.setProperty("--content-surface-fill", "#707070");
  // A language fence before (or without) Shiki renders a plain fallback `<pre>`
  // inside the same viewport. The clamp must key off the highlighted markup,
  // not the fence's language, or that fallback text sits on a darkened panel.
  const viewport = document.createElement("div");
  viewport.className = "lc-chat-code-fence-viewport";
  viewport.innerHTML = '<pre class="whitespace-pre-wrap text-foreground-muted">waiting</pre>';
  document.body.append(viewport);
  try {
    expect(readCssRgba(getComputedStyle(viewport).backgroundColor)[3]).toBe(0);

    const shiki = document.createElement("div");
    shiki.className = "lc-shiki";
    viewport.append(shiki);
    expect(colorHex(getComputedStyle(viewport).backgroundColor)).not.toBe("#707070");

    shiki.remove();
    expect(readCssRgba(getComputedStyle(viewport).backgroundColor)[3]).toBe(0);
  } finally {
    viewport.remove();
  }
});

it("keeps plain fences and controls on a white custom dark panel", async () => {
  await setViewport(390);
  html.dataset.themePreset = "custom:paper";
  html.style.setProperty("--content-surface-fill", "#ffffff");
  html.style.setProperty("--foreground", "#000000");
  const container = renderFence(
    "```text\nplain fence\n```\n\n```markdown\n# Heading\n\n    indented\n```",
  );
  await expectHighlightedFence(container);

  const plain = fenceParts(container, 0);
  expect(colorHex(getComputedStyle(plain.surface).backgroundColor)).toBe("#ffffff");
  expect(readCssRgba(getComputedStyle(plain.viewport).backgroundColor)[3]).toBe(0);
  expect(colorHex(getComputedStyle(plain.pre).color)).toBe("#000000");
  expect(colorHex(getComputedStyle(plain.toolbar).backgroundColor)).toBe("#ffffff");
  fireEvent.click(plain.toggle);
  expect(colorHex(getComputedStyle(plain.toggle).color)).toBe("#000000");

  // Only the highlighted body leaves the authored white panel.
  const highlighted = fenceParts(container, 1);
  expect(colorHex(getComputedStyle(highlighted.surface).backgroundColor)).toBe("#ffffff");
  const bodyBackground = colorHex(getComputedStyle(highlighted.viewport).backgroundColor);
  expect(bodyBackground).not.toBe("#ffffff");
  expect(colorHex(getComputedStyle(highlighted.toolbar).backgroundColor)).toBe(bodyBackground);
  const heading = Array.from(highlighted.viewport.querySelectorAll<HTMLElement>("span")).find(
    (span) => span.childElementCount === 0 && span.textContent?.includes("Heading"),
  );
  if (!heading) throw new Error("Missing highlighted heading token");
  expect(
    contrastRatio(colorHex(getComputedStyle(heading).color), bodyBackground),
  ).toBeGreaterThanOrEqual(4.5);
}, 30_000);

it("renders an embedded video once and keeps inline prose video links as badges on desktop and compact viewports", async () => {
  const markdown = [
    "![Header title swap demo](tmp/sticky-prompt-demo/header-title-swap-demo.mp4)",
    "",
    "Video file: [header-title-swap-demo.mp4](file:///project/tmp/sticky-prompt-demo/header-title-swap-demo.mp4) (`13.85s`, `60fps` H.264, `3,430 KiB`)",
  ].join("\n");

  for (const [viewportWidth, containerWidth] of [
    [1000, 760],
    [390, 358],
  ] as const) {
    await setViewport(viewportWidth);
    const { container } = renderWithI18n(
      <div
        style={
          {
            width: containerWidth,
            "--lc-chat-font-size": "14px",
            "--prompt-chip-fill": "rgba(255, 255, 255, 0.08)",
            "--prompt-chip-hover": "rgba(255, 255, 255, 0.14)",
          } as CSSProperties
        }
      >
        <ChatPaneActionsContext.Provider
          value={{
            mediaLocation: { kind: "posix", path: "/project" },
            projectLocation: { kind: "posix", path: "/project" },
          }}
        >
          <ItemMarkdownInner text={markdown} />
        </ChatPaneActionsContext.Provider>
      </div>,
    );

    const videoCards = container.querySelectorAll('[data-testid="chat-video"]');
    expect(videoCards).toHaveLength(1);
    expect(getComputedStyle(videoCards[0]!).display).toBe("flex");
    const paragraphs = Array.from(container.querySelectorAll("p"));
    expect(paragraphs).toHaveLength(1);
    const proseParagraph = paragraphs[0]!;
    expect(proseParagraph.querySelector('[data-testid="chat-video"]')).toBeNull();
    const badge = proseParagraph.querySelector<HTMLElement>(".poracode-inline-path-chip");
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toContain("header-title-swap-demo.mp4");
    const paragraphRect = proseParagraph.getBoundingClientRect();
    const badgeRect = badge!.getBoundingClientRect();
    expect(paragraphRect.height).toBeLessThan(viewportWidth >= 1000 ? 60 : 120);
    expect(badgeRect.left).toBeGreaterThanOrEqual(paragraphRect.left - 1);
    expect(badgeRect.right).toBeLessThanOrEqual(paragraphRect.right + 1);
    expect(proseParagraph.scrollWidth).toBeLessThanOrEqual(proseParagraph.clientWidth + 1);
    cleanup();
  }
}, 30_000);

it.each(["", "markdown"])(
  "aligns diagram borders after icon and emoji glyphs (%s fence)",
  async (info) => {
    await setViewport(900);
    const container = renderFence(
      [
        `\`\`\`${info}`,
        "┌─────────────────────────────┐",
        "│ ⎇ steady-ibis…      🗑  ≡  ⟳ │",
        "│     Working tree clean      │",
        "│ [ ⇅ Sync                 ▾] │",
        "│ 🔗 Link PR…                 │",
        // One space too many: only plain fences correct the source spacing.
        ...(info ? [] : ["│ ⎇ steady-ibis…  🔗   🗑  ≡  ⟳ │"]),
        "└─────────────────────────────┘",
        "```",
      ].join("\n"),
    );
    if (info) await expectHighlightedFence(container);
    const { pre } = fenceParts(container);
    const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    const rows = new Map<number, number>();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const match of (node.textContent ?? "").matchAll(/[┐│┘]/g)) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + 1);
        const rect = range.getBoundingClientRect();
        const top = Math.round(rect.top);
        rows.set(top, Math.max(rows.get(top) ?? 0, rect.right));
      }
    }
    const edges = [...rows.values()];
    expect(edges).toHaveLength(info ? 6 : 7);
    expect(Math.max(...edges) - Math.min(...edges)).toBeLessThan(0.5);
  },
);

it("copies the source spacing of a corrected diagram", async () => {
  const source = "┌───────┐\n│ 🔗   a │\n└───────┘";
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  try {
    const { copy, pre } = fenceParts(renderFence(`\`\`\`\n${source}\n\`\`\``));
    expect(pre.textContent).toContain("│ 🔗  a │");
    fireEvent.click(copy);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(source));
  } finally {
    writeText.mockRestore();
  }
});
