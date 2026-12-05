// @vitest-environment node

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const styles = readFileSync(join(process.cwd(), "src/renderer/styles.css"), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(styles);
  if (!match) throw new Error(`missing rule ${selector}`);
  return match[1]!;
}

describe("image lightbox stage image layer promotion", () => {
  it("does not promote the stage image permanently", () => {
    // A permanent will-change keeps Chromium rastering the layer at its scale-1
    // size and stretching it when the image is zoomed.
    expect(rule(".poracode-image-lightbox__image")).not.toMatch(/will-change/);
    expect(rule(".poracode-image-lightbox__image--zoomed")).not.toMatch(/will-change/);
  });

  it("promotes it only while a gesture is in flight", () => {
    expect(rule(".poracode-image-lightbox__image--interacting")).toMatch(
      /will-change:\s*transform;/,
    );
  });

  it("keeps the radius, shadow and transition on the stage image", () => {
    const base = rule(".poracode-image-lightbox__image");
    expect(base).toMatch(/border-radius:/);
    expect(base).toMatch(/box-shadow:/);
    expect(base).toMatch(/transition: transform 120ms ease-out;/);
  });
});

describe("image lightbox pager track", () => {
  it("promotes the track only while it is dragged or settling", () => {
    expect(rule(".poracode-image-lightbox__track")).not.toMatch(/will-change/);
    expect(rule(".poracode-image-lightbox__track--active")).toMatch(/will-change:\s*transform;/);
  });

  it("lays every slide over the whole stage", () => {
    const slide = rule(".poracode-image-lightbox__slide");
    expect(slide).toMatch(/position:\s*absolute;/);
    expect(slide).toMatch(/inset:\s*0;/);
  });

  it("gives the disabled prev and next buttons the zoom buttons' disabled look", () => {
    const zoomDisabled = rule(".poracode-image-lightbox__zoom-button:disabled");
    const navDisabled = rule(".poracode-image-lightbox__nav:disabled");
    expect(navDisabled).toBe(zoomDisabled);
    expect(styles).toMatch(/\.poracode-image-lightbox__nav:hover:not\(:disabled\)\s*\{/);
  });

  it("drops the image and track transitions under reduced motion", () => {
    const blocks = [
      ...styles.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g),
    ].map((match) => match[1]!);
    const block = blocks.find((candidate) => candidate.includes("poracode-image-lightbox__track"));
    expect(block).toBeDefined();
    expect(block).toMatch(/\.poracode-image-lightbox__image\s*\{[^}]*transition:\s*none;/);
    expect(block).toMatch(
      /\.poracode-image-lightbox__track\s*\{[^}]*transition:\s*none !important;/,
    );
  });
});

describe("image lightbox swipe-down dismissal", () => {
  it("scales both backdrop alphas by the dismissal's custom property", () => {
    const backdrop = "calc\\((0\\.82|0\\.96) \\* var\\(--lightbox-dismiss-backdrop, 1\\)\\)";
    expect(rule(".poracode-image-lightbox")).toMatch(new RegExp(`rgba\\(0, 0, 0, ${backdrop}\\)`));
    expect(rule("html[data-compact-layout] .poracode-image-lightbox")).toMatch(
      new RegExp(`rgba\\(0, 0, 0, ${backdrop}\\)`),
    );
  });

  it("applies the drag only behind the data-dismiss attribute", () => {
    expect(rule(".poracode-image-lightbox[data-dismiss] .poracode-image-lightbox__stage")).toMatch(
      /transform:\s*translate3d\(0, var\(--lightbox-dismiss-y, 0px\), 0\)\s*scale\(var\(--lightbox-dismiss-scale, 1\)\);/,
    );
    // The stage's resting rule carries no dismissal transform.
    expect(rule(".poracode-image-lightbox__stage")).not.toMatch(/lightbox-dismiss/);
  });

  it("fades the chrome and keeps its touches off the drag", () => {
    expect(styles).toMatch(
      /\.poracode-image-lightbox\[data-dismiss\] \.poracode-image-lightbox__footer\s*\{\s*opacity: var\(--lightbox-dismiss-chrome, 1\);/,
    );
    // The chrome is inert while dragging; the stage must stay live to keep the drag.
    expect(styles).toMatch(
      /\.poracode-image-lightbox\[data-dismiss="dragging"\] \.poracode-image-lightbox__close,/,
    );
    expect(styles).not.toMatch(
      /\.poracode-image-lightbox\[data-dismiss="dragging"\] \.poracode-image-lightbox__stage/,
    );
    expect(styles).toMatch(
      /\.poracode-image-lightbox\[data-dismiss="closing"\] \.poracode-image-lightbox__stage\s*\{\s*pointer-events: none;/,
    );
  });
});
