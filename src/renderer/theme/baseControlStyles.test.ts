import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { floatingGlassSurfaceClass } from "@/renderer/components/layout/floatingGlass";

const styles = readFileSync(join(process.cwd(), "src/renderer/styles.css"), "utf8");

function ruleFor(selector: string): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = styles.match(new RegExp(`${escapedSelector}\\s*\\{([^}]+)\\}`));
  if (!match?.[1]) throw new Error(`Missing base style for ${selector}`);
  return match[1];
}

describe("base control styles", () => {
  it("clears native titlebar inset on the desktop web client", () => {
    expect(styles).toMatch(
      /html\[data-client-host="browser"\] \.poracode-shell\s*\{\s*padding-top:\s*0;/,
    );
  });

  it("keeps neutral button variants on the theme foreground", () => {
    for (const selector of [".button--primary", ".button--secondary", ".button--tertiary"]) {
      expect(ruleFor(selector)).toContain("--button-fg: var(--foreground)");
    }
  });

  it("tracks child height tightly on tooltip and popover triggers", () => {
    expect(styles).toMatch(
      /@layer components\s*\{\s*\.tooltip__trigger\s*\{\s*display:\s*inline-flex;\s*align-items:\s*center;\s*\}\s*\}/,
    );
    expect(styles).toMatch(
      /@layer components\s*\{\s*\.popover__trigger\s*\{\s*display:\s*inline-flex;\s*align-items:\s*center;\s*\}\s*\}/,
    );
  });

  it("keeps small button icons and labels spaced and vertically centered", () => {
    expect(styles).toMatch(
      /@layer components\s*\{\s*\.button--sm\s*\{\s*line-height:\s*1rem;\s*\}\s*\.button--sm svg:not\(\[data-slot="spinner"\] svg, \[data-slot="link-icon"\] svg\)\s*\{\s*margin-inline:\s*0;/,
    );
  });

  it("uses frosted floating glass for macOS floating chrome", () => {
    expect(styles).toMatch(
      /html\[data-platform="darwin"\]\s*\{[^}]*--floating-chrome-surface:\s*color-mix\(in oklab, var\(--sidebar-background\) 80%, transparent\);[^}]*--floating-chrome-backdrop:\s*blur\(20px\) saturate\(145%\);/s,
    );
    expect(styles).toMatch(
      /html\[data-platform="darwin"\]\.dark,[^{]*html\[data-platform="darwin"\]\[data-theme="dark"\]\s*\{[^}]*--floating-chrome-surface:\s*color-mix\(\s*in oklab,\s*color-mix\(\s*in oklab,\s*var\(--sidebar-background\) 91%,\s*var\(--foreground\) 9%\s*\) 78%,\s*transparent\s*\);[^}]*--floating-chrome-backdrop:\s*blur\(20px\) saturate\(140%\);/s,
    );
    expect(styles).toMatch(
      /html:is\(\[data-platform="darwin"\], \[data-platform="win32"\]\) \.poracode-floating-chrome\s*\{[^}]*background-image:\s*none;[^}]*backdrop-filter:\s*var\(--floating-chrome-backdrop\);[^}]*box-shadow:\s*0 2px 10px rgb\(0 0 0 \/ 0\.18\);/s,
    );
  });

  it("uses slightly denser frosted glass for Windows floating chrome", () => {
    expect(styles).toMatch(
      /html\[data-platform="win32"\]\s*\{[^}]*--floating-chrome-surface:\s*color-mix\(in oklab, var\(--sidebar-background\) 86%, transparent\);[^}]*--floating-chrome-backdrop:\s*blur\(20px\) saturate\(140%\);/s,
    );
    expect(styles).toMatch(
      /html\[data-platform="win32"\]\.dark,[^{]*html\[data-platform="win32"\]\[data-theme="dark"\]\s*\{[^}]*--floating-chrome-surface:\s*color-mix\(\s*in oklab,\s*color-mix\(\s*in oklab,\s*var\(--sidebar-background\) 91%,\s*var\(--foreground\) 9%\s*\) 84%,\s*transparent\s*\);[^}]*--floating-chrome-backdrop:\s*blur\(20px\) saturate\(135%\);/s,
    );
  });

  it("uses frosted fallback chrome for web/Linux, compact PWA, and reduced-transparency bubbles", () => {
    expect(styles).toMatch(
      /@layer base\s*\{\s*:root\s*\{[^}]*--floating-chrome-surface:\s*color-mix\(in oklab, var\(--sidebar-background\) 90%, transparent\);/s,
    );
    expect(floatingGlassSurfaceClass).toContain("backdrop-blur-xl");
    expect(floatingGlassSurfaceClass).toContain("bg-[var(--floating-chrome-surface)]");
    expect(styles).toMatch(/--m-glass-alpha:\s*86%;/);
    expect(styles).toMatch(/--m-glass-blur:\s*blur\(20px\);/);
    expect(ruleFor('html[data-compact-layout]:not([data-mobile-platform="ios"])')).toContain(
      "--m-glass-alpha: 88%",
    );
    expect(styles).toMatch(
      /@media \(prefers-reduced-transparency: reduce\)[\s\S]*?html:is\(\[data-platform="darwin"\], \[data-platform="win32"\]\) \.poracode-floating-chrome,[\s\S]*?backdrop-filter:\s*none;[\s\S]*?html \.poracode-floating-chrome\.poracode-floating-chrome--bubble,[\s\S]*?html \.poracode-floating-chrome\.poracode-floating-chrome--bubble-elevated\s*\{[^}]*background-color:\s*var\(--composer-surface\);/,
    );
    // LightningCSS drops the unprefixed backdrop-filter when -webkit-backdrop-filter follows it.
    expect(styles).not.toMatch(/(?<!-webkit-)\bbackdrop-filter:[^;]+;\s*-webkit-backdrop-filter:/);
  });

  it("reads composer bubbles as a quiet translucent layer without an open-panel highlight", () => {
    expect(styles).toMatch(
      /html \.poracode-floating-chrome\.poracode-floating-chrome--bubble\s*\{[^}]*background-color:\s*color-mix\(\s*in oklab,\s*var\(--composer-surface\) 84%,\s*transparent\s*\);[^}]*border-color:\s*color-mix\(in oklab, var\(--foreground\) 2%, transparent\);[^}]*box-shadow:\s*0 1px 2px rgb\(0 0 0 \/ 0\.1\),\s*0 3px 10px rgb\(0 0 0 \/ 0\.14\);/s,
    );
    expect(styles).not.toContain("poracode-floating-chrome--bubble-active");
    expect(styles).not.toContain("poracode-floating-chrome--active");
    expect(styles).not.toContain("--floating-chrome-selected-accent");
  });

  it("elevates a lone floating scope bubble without losing the frosted material", () => {
    expect(styles).toMatch(
      /html \.poracode-floating-chrome\.poracode-floating-chrome--bubble-elevated\s*\{[^}]*background-color:\s*color-mix\(in oklab, var\(--composer-surface\) 88%, transparent\);[^}]*border-color:\s*color-mix\(in oklab, var\(--foreground\) 7%, transparent\);[^}]*box-shadow:\s*0 1px 2px rgb\(0 0 0 \/ 0\.16\),\s*0 8px 24px rgb\(0 0 0 \/ 0\.26\);/s,
    );
    expect(styles).toMatch(
      /html \.poracode-floating-chrome\.poracode-floating-chrome--bubble-elevated:hover\s*\{[^}]*border-color:\s*color-mix\(in oklab, var\(--foreground\) 10%, transparent\);/s,
    );
  });

  it("lets the auto-focused draft composer become GPU-idle", () => {
    expect(ruleFor(".poracode-composer-border-glow::before")).not.toContain("animation:");
    expect(
      ruleFor(
        ".poracode-composer-shell--draft:focus-within .poracode-composer-border-glow::before",
      ),
    ).toContain("animation: poracode-composer-border-spin 1.2s ease-out 1 both");
  });

  it("uses true-black page backgrounds for the dark Poracode theme on mobile", () => {
    const mobilePoracode = ruleFor(
      'html[data-compact-layout][data-theme="dark"][data-theme-preset="default"]',
    );
    expect(mobilePoracode).toContain("--background: #000");
    expect(mobilePoracode).toContain("--content-background: #000");
  });

  it("keeps home and thread composer collapse choreography in one 200ms motion", () => {
    expect(styles).toContain("@keyframes m-compose-content-collapse");
    expect(styles).toContain("@keyframes m-thread-compose-content-collapse");
    expect(styles).toMatch(
      /\.m-thread-compose-dock\[data-collapsing\][\s\S]*?\.poracode-composer-shell\s*\{\s*animation: m-thread-compose-content-collapse 0\.2s linear both;/,
    );
    expect(styles).toContain(
      ".m-thread-compose-dock:is(:not([data-expanded]), [data-compact-content])",
    );
    expect(styles).toContain(".m-thread-compose-dock[data-expanded]:not([data-collapsing]),");
    expect(styles).toMatch(
      /\.m-thread-compose-dock\[data-collapsing\]\[data-compact-content\][\s\S]*?\.poracode-composer-shell,[\s\S]*?\{\s*transition-duration: 0\.1s;/,
    );
    expect(styles).toContain("[data-input-has-content]");
    expect(styles).not.toContain("[contenteditable]:not(:empty)");
  });

  it("keeps direct, tooltip-wrapped send, and voice controls in the collapsed composer", () => {
    const selector = styles.match(
      /(html\[data-compact-layout\]\s+:is\(\.m-compose-dock,\s*\.m-thread-compose-dock\)[^{}]+?\.poracode-composer-toolbar\s+>\s*\.poracode-composer-actions\s+>\s*[^{]+)\s*\{\s*display:\s*none;/,
    )?.[1];
    if (!selector) throw new Error("Missing collapsed composer control rule");
    const fixture = document.createElement("div");
    fixture.innerHTML = `
      <div class="m-thread-compose-dock" data-input-has-content>
        <div class="poracode-composer-shell"><div class="poracode-composer-toolbar">
          <div class="poracode-composer-actions">
            <button id="unrelated">Attach</button>
            <button id="direct" class="poracode-composer-send">Send</button>
            <div id="wrapped" class="tooltip__trigger" data-composer-send>
              <button class="poracode-composer-send">Resume</button>
            </div>
            <div id="voice" data-composer-voice><button>Mic</button></div>
          </div>
        </div></div>
      </div>`;
    const wasCompact = document.documentElement.hasAttribute("data-compact-layout");
    document.documentElement.setAttribute("data-compact-layout", "");
    document.body.append(fixture);
    try {
      expect([...document.querySelectorAll(selector)].map((element) => element.id)).toEqual([
        "unrelated",
      ]);
    } finally {
      fixture.remove();
      document.documentElement.toggleAttribute("data-compact-layout", wasCompact);
    }
  });

  it("centers the compact pill's pinned action and summary on its one control line", () => {
    // The pill is a 44px border box with a 1px border, so its padding box is
    // the 42px control line. A control-height summary pinned to the top edge
    // and a 32px action 0.25rem off the shell corner both rode 1px low.
    const summary = ruleFor(".m-compose-summary");
    expect(summary).toContain("bottom: 0;");
    expect(summary).toContain("height: var(--m-floating-control-line-height);");
    expect(summary).not.toMatch(/\btop:/);
    // (42px - 32px) / 2 = 5px on both axes keeps the circle concentric with
    // the pill's rounded end.
    const pinned = styles.match(
      /html\[data-compact-layout\]\s+:is\(\.m-compose-dock,\s*\.m-thread-compose-dock\):is\(:not\(\[data-expanded\]\),\s*\[data-compact-content\]\)\s+\.poracode-composer-shell\s+\.poracode-composer-toolbar\s*\{([^}]+)\}/,
    )?.[1];
    if (!pinned) throw new Error("Missing pinned compact toolbar rule");
    expect(pinned).toContain("right: 0.3125rem;");
    expect(pinned).toContain("bottom: 0.3125rem;");
    expect(styles).not.toMatch(
      /\.poracode-composer-send:is\(\[disabled\],\s*\[data-disabled\],\s*\[aria-disabled="true"\]\)\s*\{\s*display:\s*none;/,
    );
    // 0.6rem expanded row padding - 0.3125rem pinned inset.
    expect(styles).toMatch(
      /@keyframes m-thread-send-settle\s*\{\s*from\s*\{\s*transform:\s*translate\(-0\.2875rem, -0\.2875rem\);/,
    );
  });

  it("avoids whole-app invalidation from compact descendant exclusions", () => {
    expect(styles).not.toContain(":not(:has(.poracode-composer-shell))");
    expect(styles).not.toContain(":not(:has(.poracode-composer-send))");
    expect(styles).not.toContain('.settings-row:has([role="switch"])');
  });

  it("uses one safe-zone token for compact headers and under-header page scrolling", () => {
    expect(styles).toContain("--m-header-height: 48px");
    expect(styles).toContain("--m-header-content-gap: 12px");
    expect(styles).toContain(
      "--m-top-safe-inset: calc(env(safe-area-inset-top) + var(--m-top-fade-gap))",
    );
    expect(styles).toContain(
      "--m-page-header-safe-zone: calc(var(--m-header-height) + var(--m-top-safe-inset))",
    );
    expect(ruleFor("html[data-compact-layout] .poracode-overlay-header")).toContain(
      "height: var(--m-page-header-safe-zone) !important",
    );
    const scrollSurface = ruleFor("html[data-compact-layout] .m-page-scroll-surface");
    expect(scrollSurface).toContain(
      "padding-top: calc(var(--m-page-header-safe-zone) + var(--m-header-content-gap))",
    );
    expect(scrollSurface).toContain("scroll-padding-top: var(--m-page-header-safe-zone)");
    expect(styles).toMatch(
      /html\[data-compact-layout\]\s*\.poracode-shell\[data-mobile-navigation\]:not\(\[data-mobile-home\]\)\s*:where\([\s\S]*?\.m-settings__body:not\(\.m-settings__body--actions\)/s,
    );
  });

  it("keeps the compact Git status rows and next-step button clear of floating chrome", () => {
    expect(ruleFor("html[data-compact-layout] .m-git-review-column")).toContain(
      "padding-top: calc(var(--m-page-header-safe-zone) + 0.25rem)",
    );
    expect(ruleFor("html[data-compact-layout] .m-mobile-workspace .m-git-review-column")).toContain(
      "padding-bottom: var(--m-floating-dock-clearance)",
    );
    expect(ruleFor("html[data-visual-keyboard-open] .m-git-stack-layers")).toContain(
      "display: none",
    );
  });

  it("vertically centers compact headers and keeps compact page chrome translucent", () => {
    const mobileHeader = ruleFor("html[data-compact-layout] .poracode-mobile-header");
    expect(mobileHeader).toContain("align-items: center");
    expect(mobileHeader).not.toContain("transform:");
    expect(mobileHeader).not.toContain("padding-bottom:");
    expect(styles).toMatch(
      /\.poracode-shell\[data-mobile-navigation\]:not\(\[data-mobile-home\]\)\s*\.poracode-overlay-header\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0 0 auto;[^}]*background:\s*transparent !important;/s,
    );
    expect(styles).toMatch(
      /\.poracode-shell\[data-mobile-navigation\]\s*\.poracode-overlay-header::before\s*\{[^}]*-webkit-backdrop-filter:\s*blur\(16px\) saturate\(140%\);[^}]*backdrop-filter:\s*blur\(16px\) saturate\(140%\);/s,
    );
  });

  it("scrolls the compact home list under a transparent header and dock", () => {
    // One full-bleed scroller that reserves the header safe zone and the dock
    // clearance at rest, so the rows can move behind both overlays.
    const scroller = ruleFor("html[data-compact-layout] .m-home-scroll");
    expect(scroller).toContain("overflow-y: auto");
    expect(scroller).toContain("margin-inline: calc(-1 * var(--m-page-inline))");
    expect(scroller).toContain("var(--m-page-header-safe-zone) + var(--m-header-content-gap)");
    expect(scroller).toContain("var(--m-floating-dock-clearance)");
    expect(styles).toContain(
      "--m-floating-dock-clearance: calc(\n    var(--m-floating-control-height) + 1.5rem + env(safe-area-inset-bottom)\n  )",
    );
    // The home header leaves layout and has no fill of its own; only a masked
    // blur fade sits behind it.
    expect(styles).toMatch(
      /\.poracode-shell\[data-mobile-navigation\]\[data-mobile-home\]\s*\.poracode-overlay-header\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0 0 auto;[^}]*background:\s*transparent !important;/s,
    );
    expect(styles).toMatch(
      /\.poracode-shell\[data-mobile-navigation\]\s*\.poracode-overlay-header::before[^{]*\{[^}]*-webkit-backdrop-filter:\s*blur\(16px\) saturate\(140%\);[^}]*backdrop-filter:\s*blur\(16px\) saturate\(140%\);[^}]*-webkit-mask-image:/s,
    );
    // The dock side gets the matching bottom-edge fade, below the dock itself.
    expect(styles).toMatch(
      /\[data-mobile-home\] \.poracode-main-sidebar::after[^{]*\{[^}]*z-index:\s*4;[^}]*pointer-events:\s*none;/s,
    );
    // The header box keeps receiving touches: rows hidden under its fade must
    // not be tappable through it.
    const homeHeader = styles.match(
      /\[data-mobile-home\]\s*\.poracode-overlay-header\s*\{([^}]*)\}/,
    )?.[1];
    expect(homeHeader).toContain("position: absolute");
    expect(homeHeader).not.toContain("pointer-events");
    // The filter trigger's state colours must not recolour other circle buttons.
    expect(styles).not.toMatch(/\.m-home-compose-action\.text-(muted|accent)\s*\{/);
    expect(styles).toMatch(/\.m-home-compose-action\[data-surface="header"\]\s*\{/);
    // The retired inner-panel layout must not return for compact.
    expect(styles).not.toContain("poracode-flat-thread-scroll");
    expect(styles).not.toContain("poracode-flat-done-section");
  });

  it("gives compact PWA menu rows a touch-friendly minimum height", () => {
    expect(styles).toContain("html[data-compact-layout] .menu-item,");
    expect(styles).toContain("html[data-compact-layout] .list-box-item,");
    expect(styles).toContain("html[data-compact-layout] .poracode-menu-item,");
    expect(ruleFor("html[data-compact-layout] .poracode-menu-action")).toContain(
      "min-height: var(--m-tap-min)",
    );
  });

  it("keeps bottom-sheet actions compact without sticky touch hover", () => {
    expect(ruleFor(".m-sheet-action")).toContain("border-radius: var(--content-surface-radius)");
    expect(ruleFor(".m-sheet-action:active")).toContain("background: var(--row-hover)");
    expect(styles).toMatch(/@media \(hover: hover\)\s*\{\s*\.m-sheet-action:hover\s*\{/);
  });

  it("keeps bottom-sheet safe-area clearance inside menu scroll ranges", () => {
    expect(ruleFor(".m-sheet:has(.m-sheet-list)")).toContain("padding-bottom: 0");
    expect(ruleFor(".m-sheet-list")).toContain(
      "scroll-padding-bottom: calc(0.75rem + env(safe-area-inset-bottom))",
    );
    expect(ruleFor(".m-sheet-list::after")).toContain(
      "flex: 0 0 calc(0.375rem + env(safe-area-inset-bottom))",
    );
  });

  it("keeps anchored HeroUI overlays geometrically stable while entering and exiting", () => {
    for (const selector of [
      ".popover",
      ".dropdown__popover",
      ".select__popover",
      ".autocomplete__popover",
      ".combo-box__popover",
      ".color-picker__popover",
      ".tooltip",
    ]) {
      expect(styles).toContain(selector);
    }
    // Opacity only: a transform in the enter/exit animation would move the
    // surface and poison React Aria's rect-based positioning.
    expect(styles).toMatch(/\[data-entering="true"\] \{\s*animation: heroui-overlay-fade-in 120ms/);
    expect(styles).toMatch(/\[data-exiting="true"\] \{\s*animation: heroui-overlay-fade-out 80ms/);
    // Overlay triggers stay unscaled while pressed/open so the anchor rect
    // React Aria positions against cannot alternate between two sizes. The
    // will-change hint rides along with HeroUI's pressed scale; left in place
    // it promotes a layer that rerasterizes the trigger's icons onto a
    // different pixel grid while the popup is open.
    expect(styles).toMatch(
      /:is\(\.button, \.dropdown__trigger, \.menu-item\)\[aria-haspopup\]:is\(\s*:active,\s*\[data-pressed="true"\],\s*\[aria-expanded="true"\]\s*\),\s*\.popover__trigger \.button:is\(:active, \[data-pressed="true"\]\) \{\s*transform: none;\s*will-change: auto;/,
    );
  });

  it("composes toast swipe dismissal with HeroUI's stack transform", () => {
    const toast = styles.match(/^\.lc-toast\s*\{([^}]+)\}/m)?.[1];
    expect(toast).toBeDefined();
    expect(toast).toContain("display: flex");
    expect(toast).toContain("padding: 0");
    expect(toast).toContain("border-radius: 10px");
    expect(toast).toContain("var(--toast-y, 0px)");
    expect(toast).toContain("var(--toast-enter, 0%)");
    expect(toast).toContain("scale(var(--toast-scale, 1))");
    expect(toast).toContain("translate3d(var(--lc-toast-swipe-x), var(--lc-toast-swipe-y), 0)");
    expect(toast).toContain("height var(--toast-height-duration, 350ms)");
    expect(toast).not.toContain("filter:");
    expect(ruleFor('.lc-toast[data-swipe-dragging="true"]')).toContain(
      "filter: opacity(var(--lc-toast-swipe-opacity))",
    );
    expect(ruleFor('.lc-toast[data-swipe-dismissing="true"]')).toContain(
      "filter: opacity(var(--lc-toast-swipe-opacity))",
    );
  });

  it("applies floating glass styling, reduced-motion/transparency fallbacks, and compact/iOS toast sizing", () => {
    const darkToast = ruleFor("html .poracode-floating-chrome.poracode-floating-chrome--toast");
    expect(darkToast).toContain("backdrop-filter: blur(24px) saturate(145%)");
    expect(darkToast).toContain("color-mix(in oklab, var(--composer-surface) 94%, transparent)");
    expect(darkToast).toContain("color-mix(in oklab, var(--foreground) 10%, transparent)");
    const lightToast = ruleFor(
      'html:is(.light, [data-theme="light"]) .poracode-floating-chrome.poracode-floating-chrome--toast',
    );
    expect(lightToast).toContain("color-mix(in oklab, var(--surface) 96%, transparent)");
    expect(lightToast).toContain("color-mix(in oklab, var(--foreground) 10%, transparent)");
    expect(styles).toMatch(
      /@media \(prefers-reduced-transparency: reduce\)[\s\S]*?html \.poracode-floating-chrome\.poracode-floating-chrome--toast\s*\{[^}]*backdrop-filter:\s*none;[^}]*\}[\s\S]*?html \.poracode-floating-chrome\.poracode-floating-chrome--toast\s*\{[^}]*background-color:\s*var\(--overlay\);[^}]*\}[\s\S]*?html:is\(\.light, \[data-theme="light"\]\)\s*\.poracode-floating-chrome\.poracode-floating-chrome--toast\s*\{[^}]*background-color:\s*var\(--surface\);/,
    );
    expect(styles).toMatch(
      /@supports \(-webkit-touch-callout: none\)[\s\S]*?\.lc-toast-region\.toast-region--bottom-end \.lc-toast\s*\{[^}]*width:\s*min\(var\(--toast-width\),\s*calc\(100vw - 1\.5rem\)\);/,
    );
    expect(styles).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.lc-toast,[\s\S]*?\.lc-toast\[data-swipe-dismissing="true"\],[\s\S]*?\.lc-toast__main--interactive,[\s\S]*?\.lc-toast \.toast__close-button\s*\{[^}]*transition:\s*none;[^}]*animation:\s*none;/,
    );
    expect(ruleFor(".lc-toast__title--reserve-1,\n.lc-toast__title--reserve-2")).toContain(
      "min-height: 1.375rem",
    );
    expect(
      ruleFor(
        "html[data-coarse-input] :is(.lc-toast__title--reserve-1, .lc-toast__title--reserve-2)",
      ),
    ).toContain("min-height: 2.25rem");
    expect(ruleFor(".lc-toast .toast__close-button")).toContain("opacity: 1");
    expect(
      ruleFor("html[data-compact-layout] .lc-toast-region.toast-region--bottom-end"),
    ).toContain(
      "bottom: calc(var(--m-floating-dock-clearance) + var(--m-keyboard-visibility-offset, 0px))",
    );
  });

  it("uses shared translucent chrome for bottom-sheet headers", () => {
    const header = ruleFor(".m-sheet-head");
    expect(header).toContain(
      "var(--m-sheet-surface, var(--sidebar-background, var(--background))) 78%",
    );
    expect(header).toContain("backdrop-filter: blur(16px) saturate(130%)");
    expect(ruleFor(".m-sheet-scroll")).toContain("overflow-y: auto");
    expect(ruleFor(".m-sheet-scroll > .m-sheet-head")).toContain("position: sticky");
    expect(ruleFor(".m-sheet-scroll > .m-sheet-list")).toContain("overflow-y: visible");
    expect(ruleFor(".m-sheet-grabber")).toContain(
      "var(--m-sheet-surface, var(--sidebar-background, var(--background))) 78%",
    );
  });

  it("keeps dark sidebar selection, glass override, and compact press tokens scoped", () => {
    const dark = ruleFor('[data-theme="dark"]');
    expect(dark).toContain(
      "--sidebar-row-hover: color-mix(in oklab, var(--foreground) 3.5%, transparent);",
    );
    expect(dark).toContain("--sidebar-row-active: var(--content-surface-fill);");
    expect(styles).toMatch(
      /html\[data-sidebar-glass="on"\]\[data-theme="dark"\]\s*\.poracode-sidebar-aside:not\(\.poracode-sidebar-aside--overlay\)\s*\{/,
    );
    const glass = ruleFor(".poracode-sidebar-aside:not(.poracode-sidebar-aside--overlay)");
    expect(glass).toMatch(
      /--row-active:\s*var\(\s*--sidebar-row-active-override,\s*color-mix\(in oklab, var\(--foreground\) 7\.5%, transparent\)\s*\);/,
    );
    expect(glass).toMatch(
      /--sidebar-thread-press:\s*var\(\s*--sidebar-row-active-override,\s*color-mix\(in oklab, var\(--foreground\) 12%, transparent\)\s*\);/,
    );
    const compactActive = ruleFor("html[data-compact-layout] .poracode-sidebar-thread-row:active");
    expect(compactActive).toContain(
      "background: var(--sidebar-thread-press, var(--row-active, var(--row-hover)));",
    );
  });

  it("defers bottom-sheet enter keyframes until the backdrop is revealed", () => {
    expect(ruleFor(".m-sheet-backdrop:not([data-entered]):not([data-closing])")).toContain(
      "opacity: 0",
    );
    expect(ruleFor(".m-sheet-backdrop[data-entered]")).toContain(
      "animation: poracode-sheet-backdrop-in",
    );
    expect(ruleFor(".m-sheet-backdrop:not([data-entered]):not([data-closing]) .m-sheet")).toContain(
      "transform: translateY(100%)",
    );
    expect(ruleFor(".m-sheet-backdrop[data-entered] .m-sheet")).toContain(
      "animation: poracode-sheet-in",
    );
  });

  it("stacks bottom sheets at HeroUI's overlay z-index level", () => {
    // ruleFor(".m-sheet-backdrop") would return the earlier iOS-standalone
    // scoped rule, so anchor to the unscoped main rule instead.
    const mainRule = styles.match(/^\.m-sheet-backdrop\s*\{([^}]+)\}/m)?.[1];
    if (!mainRule) throw new Error("Missing main .m-sheet-backdrop style");
    expect(mainRule).toContain("z-index: var(--z-index-overlay, 100000)");
  });

  it("scopes both compact focus selectors and keeps the desktop active wash", () => {
    const active = '.poracode-menu-item[data-active="true"]';
    const list =
      '.poracode-menu .list-box-item[data-focus-visible="true"]:not([data-disabled="true"])';
    const compact = ":is(html[data-compact-layout], .m-sheet)";
    const normalized = styles.replace(/\s+/gu, " ");
    expect(normalized).toContain(`${list}, ${active} { background-color: var(--default);`);
    expect(normalized).toContain(
      `${compact} .poracode-model-menu-listbox ${active}, ${compact} ${list} { background-color: var(--row-hover);`,
    );
    expect(normalized).not.toContain(`, ${active} { background-color: var(--row-hover);`);
  });

  it("keeps menu search off the rows and shares the sidebar field surface", () => {
    const field = ruleFor(".poracode-search-field");
    expect(field).toContain("background: var(--field-background)");
    expect(field).toContain("border-radius: var(--content-surface-radius)");
    expect(field).toContain("border: 0");
    expect(field).toContain("height: auto");
    expect(field).toContain("min-height: 32px");
    expect(ruleFor(".poracode-search-field > svg")).toContain("margin: 0");
    const heroInput = ruleFor(
      ".poracode-search-field.search-field__group input.search-field__input,\n  .poracode-search-field input",
    );
    expect(heroInput).toContain("padding-inline: 2.25rem 0.625rem");
    expect(heroInput).not.toContain("font-size:");
    expect(ruleFor(".m-sheet .poracode-search-field input")).toContain("font-size: 1rem");
    const focus = ruleFor(
      "html[data-keyboard-navigation] .poracode-search-field:has(input:focus-visible)",
    );
    expect(focus).toContain("outline: var(--focus-outline-width) solid var(--focus)");
    expect(focus).toContain("outline-offset: var(--focus-outline-offset)");
    expect(ruleFor(".poracode-menu-search")).toContain("margin: 0.375rem 0.375rem 0.5rem");
  });

  it("styles mobile drawer separators, split active rows, and search capsule cleanly", () => {
    const separatorRule = styles.match(
      /\.m-sheet-list \[role="separator"\],\s*\.m-sheet-list hr\s*\{([^}]*)\}/,
    )?.[1];
    expect(separatorRule).toContain("flex: none");
    expect(separatorRule).toContain("background: transparent");
    expect(styles).toContain('.m-sheet-action--split:has(> [aria-pressed="true"])');
    expect(ruleFor(".m-sheet-head:has(> button)")).toContain("padding-right: 0.75rem");
    expect(ruleFor(".m-sheet-section")).toContain("color: var(--muted)");
    expect(ruleFor(".m-sheet .poracode-search-field")).toContain(
      "min-height: var(--m-tap-min, 44px)",
    );
    expect(
      ruleFor(":is(html[data-compact-layout], .m-sheet) .poracode-model-menu-header"),
    ).toContain("color: var(--muted)");
  });

  it("hides header swap outgoing ghosts under prefers-reduced-motion", () => {
    const start = styles.lastIndexOf("@media (prefers-reduced-motion: reduce)");
    if (start < 0) throw new Error("Missing prefers-reduced-motion media block");
    const reducedMotionBlock = styles.slice(start);
    expect(reducedMotionBlock).toMatch(
      /\.poracode-header-swap-out-up,\s*\.poracode-header-swap-out-down\s*\{\s*display:\s*none;/,
    );
  });

  it("defines right window-controls clearance and narrow hover-reveal rules", () => {
    expect(styles).toContain("[data-right-window-chrome]");
    expect(styles).toContain(
      '[data-right-window-chrome] [data-aside-orientation="vertical"] .poracode-right-panel-nav',
    );
    expect(styles).toContain("padding-right: var(--poracode-right-window-controls-clearance);");
    expect(styles).toContain(
      '[data-right-chrome-owner="content"] .poracode-right-window-controls-pad',
    );
    expect(styles).toContain("[data-pane-top-row]");
    expect(styles).toContain("[data-pane-top-right]");
    expect(styles).toContain(".poracode-thread-pane-header:not([data-renaming])");
    expect(styles).toContain(".poracode-thread-header-row");
    expect(styles).toContain("z-index: 25;");
    expect(styles).toContain(".poracode-reclaimed-page-drag-spacer");
    expect(styles).toContain('html[data-client-host="electron"] [data-overlay-surface]');
    expect(styles).toContain(':has([aria-expanded="true"], [data-open="true"])');
    expect(styles).toContain(
      "margin-left: max(0px, calc((100% - var(--poracode-chat-max-width, 920px)) / 2));",
    );
  });

  it("keeps the reclaimed content drag strip at full titlebar height behind interactive controls and portaled overlays", () => {
    const dragRule = ruleFor(".poracode-content-drag-region");
    expect(dragRule).toContain("height: env(titlebar-area-height, 32px);");
    expect(dragRule).not.toContain("12px");
    expect(dragRule).toContain("z-index: 0;");
    expect(ruleFor("[data-right-window-chrome] .poracode-content-drag-region")).toContain(
      "height: env(titlebar-area-height, 36px);",
    );

    const contentNoDragMatch = styles.match(
      /html\[data-client-host="electron"\]\s*\[data-content-drag-region\]\s*:is\(([^)]*)\)\s*\{([^}]*)\}/s,
    );
    expect(contentNoDragMatch).not.toBeNull();
    const contentSelector = contentNoDragMatch?.[1] ?? "";
    const contentBody = contentNoDragMatch?.[2] ?? "";
    for (const token of [
      "button",
      "a[href]",
      "input",
      '[role="button"]',
      '[role="separator"][tabindex]',
      '[aria-roledescription="draggable"]',
    ]) {
      expect(contentSelector).toContain(token);
    }
    expect(contentBody).toContain("-webkit-app-region: no-drag;");
    expect(contentBody).toContain("app-region: no-drag;");

    const portaledNoDragMatch = styles.match(
      /html\[data-client-host="electron"\]\s*:is\(([^)]*\.poracode-popover-surface[^)]*)\)\s*\{([^}]*)\}/s,
    );
    expect(portaledNoDragMatch).not.toBeNull();
    const portaledSelector = portaledNoDragMatch?.[1] ?? "";
    const portaledBody = portaledNoDragMatch?.[2] ?? "";
    for (const token of [".popover", ".dropdown__popover", '[role="dialog"]', '[role="menu"]']) {
      expect(portaledSelector).toContain(token);
    }
    expect(portaledBody).toContain("-webkit-app-region: no-drag;");
    expect(portaledBody).toContain("app-region: no-drag;");
  });

  it("keeps viewport-dependent window-controls variables off the shell", () => {
    // Inherited from the shell, these restyle the whole app on every resize step.
    const declaring = [
      ...styles.matchAll(/([^{}]*)\{[^{}]*--poracode-right-window-controls-(?:inset|clearance):/g),
    ];
    expect(declaring).toHaveLength(1);
    const selector = declaring[0]?.[1]?.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(selector?.replace(/\s+/g, " ").trim()).toBe(
      "[data-right-window-chrome] :is( .poracode-right-panel-nav, .poracode-right-window-controls-pad, .poracode-thread-header-inner, [data-draft-compact-header], [data-placeholder-header] )",
    );
  });

  it("clamps HeroUI popovers inside the viewport and pins virtualized Select width", () => {
    expect(styles).toMatch(
      /\.popover,\s*\.select__popover,\s*\.combo-box__popover\s*\{\s*max-width:\s*min\(100%,\s*calc\(100svw - 2rem\)\);/,
    );
    expect(styles).toMatch(
      /\.select__popover,\s*\.combo-box__popover\s*\{\s*min-width:\s*min\(var\(--trigger-width,\s*0px\),\s*calc\(100svw - 2rem\)\);/,
    );
    expect(styles).toMatch(
      /\.select__popover:has\(>\s*\[data-slot="list-box"\]\[data-virtualized="true"\]\)\s*\{\s*width:\s*min\(var\(--trigger-width,\s*0px\),\s*calc\(100svw - 2rem\)\);\s*overflow-x:\s*hidden;/,
    );
    expect(ruleFor(".poracode-menu .list-box-item:has(> [data-row-tooltip])")).toContain(
      "padding: 0;",
    );
    expect(ruleFor(".poracode-menu .list-box-item > [data-row-tooltip]")).toContain(
      "padding-inline: var(--poracode-menu-item-px) var(--poracode-menu-item-pe);",
    );
  });

  it("unifies popover, dropdown, tooltip, and custom popover surfaces on borderless frosted overlay", () => {
    expect(styles).toContain(
      "--popover-surface: color-mix(in oklab, var(--overlay) 96%, transparent);",
    );
    expect(styles).toContain(
      "--popover-surface: color-mix(in oklab, var(--overlay) 94%, transparent);",
    );
    expect(styles).toContain("--popover-radius: var(--radius-4xl);");
    // Keep `-webkit-backdrop-filter` before `backdrop-filter` so LightningCSS preserves the standard property.
    expect(styles).toMatch(
      /\.poracode-popover-surface,\s*\.poracode-mention-popover,\s*\.popover,\s*\.dropdown__popover,\s*\.select__popover,\s*\.autocomplete__popover,\s*\.combo-box__popover,\s*\.color-picker__popover,\s*\.tooltip\s*\{\s*background-color:\s*var\(--popover-surface\);\s*border:\s*none;\s*border-radius:\s*var\(--popover-radius\);\s*box-shadow:\s*var\(--overlay-shadow\);\s*-webkit-backdrop-filter:\s*blur\(24px\) saturate\(110%\);\s*backdrop-filter:\s*blur\(24px\) saturate\(110%\);/s,
    );
    expect(ruleFor(".poracode-mention-popover")).not.toContain("border:");
    expect(ruleFor(".poracode-mention-popover")).not.toContain("border-radius:");
    expect(ruleFor(".poracode-mention-popover")).not.toContain("box-shadow:");
    expect(styles).toMatch(
      /@media \(prefers-reduced-transparency: reduce\)[\s\S]*?\.poracode-popover-surface,\s*\.popover,\s*\.dropdown__popover,\s*\.select__popover,\s*\.autocomplete__popover,\s*\.combo-box__popover,\s*\.color-picker__popover,\s*\.tooltip,\s*\.poracode-mention-popover\s*\{[^}]*--popover-surface:\s*var\(--overlay\);[^}]*-webkit-backdrop-filter:\s*none;\s*backdrop-filter:\s*none;\s*background-color:\s*var\(--overlay\);/s,
    );
  });
});
