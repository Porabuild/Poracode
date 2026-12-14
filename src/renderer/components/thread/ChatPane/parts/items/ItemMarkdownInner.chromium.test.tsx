import { cleanup, fireEvent } from "@testing-library/react";
import type { CSSProperties } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { contrastRatio, toHex } from "@/renderer/theme/colorMath";
import { readCssRgba } from "@/renderer/testUtils/cssColor";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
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
  expect(style.position).toBe("static");
  expect(style.visibility).toBe("visible");
  expect(style.opacity).toBe("1");
  expect(toolbarRect.width).toBeGreaterThan(0);
  expect(toolbarRect.height).toBeGreaterThan(0);
  // In flow above the body, so scrolling the body cannot cover the controls.
  expect(toolbarRect.bottom).toBeLessThanOrEqual(viewportRect.top + 0.5);
  expect(toolbarRect.right).toBeLessThanOrEqual(surfaceRect.right + 0.5);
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

function expectUnwrappedFence(container: HTMLElement, index = 0) {
  const { host, surface, viewport, toggle, pre } = fenceParts(container, index);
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
])("wraps a $name fence without overflowing its shared surface", async ({ info }) => {
  await setViewport(390);
  await document.fonts.ready;
  const container = renderFence(`Before.\n\n\`\`\`${info}\n${BODY}\n\`\`\`\n\nAfter.`);

  expect(container.querySelectorAll(".lc-chat-code-fence")).toHaveLength(1);
  expectWrappedFence(container);
});

it("wraps a highlighted markdown fence without overflowing its shared surface", async () => {
  await setViewport(390);
  await document.fonts.ready;
  const container = renderFence(FENCE);
  await expectHighlightedFence(container);

  expect(container.querySelectorAll(".lc-chat-code-fence")).toHaveLength(1);
  expectWrappedFence(container);
}, 30_000);

it.each([
  { name: "bare", info: "" },
  { name: "text", info: "text" },
  { name: "unknown", info: "not-a-language" },
  { name: "highlighted markdown", info: "markdown", highlighted: true },
])(
  "unwraps a $name fence into its own scrolling viewport",
  async ({ info, highlighted }) => {
    await setViewport(390);
    await document.fonts.ready;
    const container = renderFence(`Before.\n\n\`\`\`${info}\n${BODY}\n\`\`\`\n\nAfter.`);
    if (highlighted) await expectHighlightedFence(container);

    const { host, viewport, toggle, pre } = fenceParts(container);
    expectWrappedFence(container);
    fireEvent.click(toggle);
    expectUnwrappedFence(container);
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
  expectWrappedFence(container, 0);
  expectWrappedFence(container, 1);

  fireEvent.click(first.toggle);
  expectUnwrappedFence(container, 0);
  expectWrappedFence(container, 1);

  first.viewport.scrollLeft = 80;
  await vi.waitFor(() => expect(first.viewport.scrollLeft).toBeGreaterThan(0));

  fireEvent.click(second.toggle);
  expectUnwrappedFence(container, 1);
  expect(first.toggle.getAttribute("aria-pressed")).toBe("false");
  expect(first.viewport.scrollLeft).toBeGreaterThan(0);
  expect(second.viewport.scrollLeft).toBe(0);

  fireEvent.click(first.toggle);
  expect(first.toggle.getAttribute("aria-pressed")).toBe("true");
  expect(first.viewport.scrollLeft).toBe(0);
  expectWrappedFence(container, 0);
  expectUnwrappedFence(container, 1);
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
  await vi.waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("false"));
  await userEvent.keyboard(" ");
  await vi.waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("true"));
});

it("natively scrolls an unwrapped fence right then left from its focusable region", async () => {
  await setViewport(390);
  await document.fonts.ready;
  const container = renderFence(`\`\`\`text\n${BODY}\n\`\`\``);
  const { viewport, toggle } = fenceParts(container);
  const { userEvent } = await browserInput();

  fireEvent.click(toggle);
  expectUnwrappedFence(container);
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

it.each([390, 900])("keeps the controls visible above the body at %ipx", async (width) => {
  await setViewport(width);
  await document.fonts.ready;
  const container = renderFence(`\`\`\`text\n${BODY}\n\`\`\``);

  expect(container.querySelector(".lc-chat-code-fence-toolbar")).not.toBeNull();
  expectVisibleToolbar(container);
  fireEvent.click(fenceParts(container).toggle);
  expectUnwrappedFence(container);
  expectVisibleToolbar(container);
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
  // syntax colors. Only the code body is clamped; the card and its toolbar
  // keep the authored fill, and the actual heading token stays readable.
  expect(surfaceBackground).toBe("#707070");
  expect(bodyBackground).not.toBe("#707070");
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
  expect(colorHex(getComputedStyle(plain.toggle).color)).toBe("#000000");

  // Only the highlighted body leaves the authored white panel.
  const highlighted = fenceParts(container, 1);
  expect(colorHex(getComputedStyle(highlighted.surface).backgroundColor)).toBe("#ffffff");
  const bodyBackground = colorHex(getComputedStyle(highlighted.viewport).backgroundColor);
  expect(bodyBackground).not.toBe("#ffffff");
  const heading = Array.from(highlighted.viewport.querySelectorAll<HTMLElement>("span")).find(
    (span) => span.childElementCount === 0 && span.textContent?.includes("Heading"),
  );
  if (!heading) throw new Error("Missing highlighted heading token");
  expect(
    contrastRatio(colorHex(getComputedStyle(heading).color), bodyBackground),
  ).toBeGreaterThanOrEqual(4.5);
}, 30_000);
