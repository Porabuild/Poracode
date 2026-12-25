import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import "@/renderer/tailwind.css";
import { applyAppTheme } from "@/renderer/theme/applyAppTheme";
import { relativeLuminance } from "@/renderer/theme/colorMath";
import { APP_THEME_PRESETS } from "@/renderer/theme/themePresets";
import { readCompositedCssRgba, readCssRgba } from "@/renderer/testUtils/cssColor";

afterEach(cleanup);

function luminanceOf(cssColor: string) {
  const [r, g, b, a] = readCssRgba(cssColor);
  expect(a).toBe(255);
  return relativeLuminance([r, g, b]);
}

function compositedLuminanceOf(fgCss: string, bgCss: string) {
  const [r, g, b, a] = readCompositedCssRgba(fgCss, bgCss);
  expect(a).toBe(255);
  return relativeLuminance([r, g, b]);
}

function withCompactComposer(
  mode: "dark" | "light",
  run: (
    samples: {
      id: string;
      pageLum: number;
      wrapperLum: number;
      innerLum: number;
      wrapperBorderAlpha: number;
      animatingBorderAlpha: number;
    }[],
  ) => void,
) {
  const html = document.documentElement;
  const previousTheme = html.getAttribute("data-theme");
  const previousPreset = html.getAttribute("data-theme-preset");
  const hadCompact = html.hasAttribute("data-compact-layout");
  const hadLight = html.classList.contains("light");
  const hadDark = html.classList.contains("dark");

  html.setAttribute("data-compact-layout", "");
  html.setAttribute("data-theme", mode);
  html.classList.toggle("light", mode === "light");
  html.classList.toggle("dark", mode === "dark");

  try {
    const { getByTestId } = render(
      <>
        <div data-testid="page-canvas" style={{ backgroundColor: "var(--background)" }} />
        <div className="m-compose-dock" data-expanded="">
          <div className="m-compose-bubble" data-testid="wrapper">
            <section className="m-draft">
              <div className="poracode-composer-shell" data-testid="inner-composer">
                Composer
              </div>
            </section>
          </div>
        </div>
        <div className="m-compose-dock" data-expanded="">
          <div className="m-compose-bubble" data-height-animating="" data-testid="animating">
            <section className="m-draft" />
          </div>
        </div>
      </>,
    );

    const pageCanvas = getByTestId("page-canvas");
    const wrapper = getByTestId("wrapper");
    const innerComposer = getByTestId("inner-composer");
    const animating = getByTestId("animating");

    const samples = APP_THEME_PRESETS.map(({ id }) => {
      applyAppTheme(html, mode, id);
      const pageBg = getComputedStyle(pageCanvas).backgroundColor;
      const wrapperStyle = getComputedStyle(wrapper);
      const innerStyle = getComputedStyle(innerComposer);
      const [, , , wrapperBorderAlpha] = readCssRgba(wrapperStyle.borderTopColor);
      const [, , , animatingBorderAlpha] = readCssRgba(getComputedStyle(animating).borderTopColor);

      return {
        id,
        pageLum: luminanceOf(pageBg),
        wrapperLum: luminanceOf(wrapperStyle.backgroundColor),
        innerLum: compositedLuminanceOf(innerStyle.backgroundColor, wrapperStyle.backgroundColor),
        wrapperBorderAlpha,
        animatingBorderAlpha,
      };
    });

    run(samples);
  } finally {
    applyAppTheme(html, mode, "default");
    html.classList.toggle("light", hadLight);
    html.classList.toggle("dark", hadDark);
    if (!hadCompact) html.removeAttribute("data-compact-layout");
    if (previousTheme === null) html.removeAttribute("data-theme");
    else html.setAttribute("data-theme", previousTheme);
    if (previousPreset === null) html.removeAttribute("data-theme-preset");
    else html.setAttribute("data-theme-preset", previousPreset);
  }
}

it("elevates the expanded compact home composer wrapper borderlessly across all dark themes", () => {
  withCompactComposer("dark", (samples) => {
    for (const s of samples) {
      expect(s.animatingBorderAlpha, `${s.id}/dark animating border`).toBe(0);
      expect(s.wrapperLum, `${s.id}/dark wrapper lifts off page canvas`).toBeGreaterThan(s.pageLum);
      expect(s.innerLum, `${s.id}/dark inner composer steps brighter`).toBeGreaterThan(
        s.wrapperLum,
      );
      expect(s.wrapperBorderAlpha, `${s.id}/dark wrapper is borderless`).toBe(0);
    }
  });
});

it("keeps a light-mode hairline and clean inner composer step across all light themes", () => {
  withCompactComposer("light", (samples) => {
    for (const s of samples) {
      expect(s.animatingBorderAlpha, `${s.id}/light animating border`).toBe(0);
      expect(s.innerLum, `${s.id}/light inner composer steps darker`).toBeLessThan(s.wrapperLum);
      expect(s.wrapperBorderAlpha, `${s.id}/light wrapper keeps soft hairline`).toBeGreaterThan(0);
    }
  });
});

it("fits all 4 controls with a left + circle and centered icons on 375px Home and Thread docks", () => {
  const html = document.documentElement;
  const previousTheme = html.getAttribute("data-theme");
  const hadCompact = html.hasAttribute("data-compact-layout");
  const hadDark = html.classList.contains("dark");
  const hadLight = html.classList.contains("light");

  html.setAttribute("data-compact-layout", "");
  html.setAttribute("data-theme", "dark");
  html.classList.add("dark");
  html.classList.remove("light");

  try {
    for (const [label, dockClass, widthPx] of [
      ["home-375", "m-compose-dock", 301],
      ["thread-375", "m-thread-compose-dock", 344],
    ] as const) {
      cleanup();
      const { getByTestId } = render(
        <div className={dockClass} data-expanded="" style={{ width: `${widthPx}px` }}>
          <div className="poracode-composer-shell">
            <div
              className="poracode-composer-toolbar poracode-composer-toolbar--compact relative flex items-end justify-between gap-3"
              data-wrap-level="5"
              data-testid="toolbar"
            >
              <div className="flex shrink-0 items-end gap-1">
                <button
                  type="button"
                  aria-label="Add attachment or capability"
                  data-slot="button"
                  data-testid="add"
                  className="button button--icon-only button--sm button--ghost poracode-composer-menu poracode-composer-add-menu"
                >
                  <span style={{ display: "inline-block", width: 16, height: 16 }} />
                </button>
              </div>
              <div className="relative min-w-0 flex-1">
                <div
                  data-testid="controls"
                  className="flex min-w-0 flex-nowrap items-center gap-1 overflow-hidden [&>*]:shrink-0"
                  style={{ height: "2.25rem" }}
                >
                  <button
                    type="button"
                    data-slot="button"
                    data-testid="ctrl-model"
                    className="button button--sm button--ghost poracode-composer-menu poracode-composer-model-control"
                  >
                    <span style={{ display: "inline-block", width: 14, height: 14 }} />
                    <span data-collapse-tier="5" className="poracode-composer-label-hideable">
                      Fixture Pro
                    </span>
                  </button>
                  <button
                    type="button"
                    data-slot="button"
                    data-testid="ctrl-effort"
                    className="button button--sm button--ghost poracode-composer-menu poracode-composer-effort-control"
                  >
                    <span style={{ display: "inline-block", width: 16, height: 16 }} />
                    <span data-collapse-tier="4" className="poracode-composer-label-hideable">
                      Medium
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label="Fast"
                    data-testid="ctrl-fast"
                    className="toggle-button toggle-button--sm toggle-button--ghost poracode-composer-toggle min-w-9 px-2"
                  >
                    <span style={{ display: "inline-block", width: 16, height: 16 }} />
                  </button>
                  <button
                    type="button"
                    data-slot="button"
                    data-testid="ctrl-permission"
                    className="button button--sm button--ghost poracode-composer-menu"
                  >
                    <span style={{ display: "inline-block", width: 16, height: 16 }} />
                    <span data-collapse-tier="1" className="poracode-composer-label-hideable">
                      Auto
                    </span>
                  </button>
                </div>
              </div>
              <div className="poracode-composer-actions flex shrink-0 items-end gap-1">
                <button
                  type="button"
                  aria-label="Start voice input"
                  data-slot="button"
                  data-testid="voice"
                  className="button button--icon-only button--sm button--ghost poracode-composer-menu min-w-9 px-2"
                >
                  <span style={{ display: "inline-block", width: 16, height: 16 }} />
                </button>
                <button
                  type="button"
                  aria-label="Send message"
                  data-slot="button"
                  data-testid="send"
                  className="button button--icon-only button--sm button--primary poracode-composer-send"
                >
                  <span style={{ display: "inline-block", width: 16, height: 16 }} />
                </button>
              </div>
            </div>
          </div>
        </div>,
      );

      const addEl = getByTestId("add");
      const controlsEl = getByTestId("controls");
      const controlIds = ["ctrl-model", "ctrl-effort", "ctrl-fast", "ctrl-permission"] as const;
      const controlEls = controlIds.map((id) => getByTestId(id));
      const voiceEl = getByTestId("voice");
      const sendEl = getByTestId("send");

      const addRect = addEl.getBoundingClientRect();
      const controlsRect = controlsEl.getBoundingClientRect();
      const addStyle = getComputedStyle(addEl);
      const sendStyle = getComputedStyle(sendEl);
      const [, , , addBgAlpha] = readCssRgba(addStyle.backgroundColor);

      expect(Math.round(addRect.width), `${label} + width`).toBe(32);
      expect(Math.round(addRect.height), `${label} + height`).toBe(32);
      expect(
        parseFloat(addStyle.borderTopLeftRadius),
        `${label} + circular`,
      ).toBeGreaterThanOrEqual(16);
      expect(addBgAlpha, `${label} + circular surface tint`).toBeGreaterThan(0);
      expect(addRect.right, `${label} + on left of controls`).toBeLessThanOrEqual(
        controlsRect.left,
      );

      expect(controlsEl.scrollWidth, `${label} controls do not overflow`).toBeLessThanOrEqual(
        controlsEl.clientWidth,
      );
      for (const el of controlEls) {
        const r = el.getBoundingClientRect();
        expect(r.width, `${label} ${el.dataset.testid} visible`).toBeGreaterThanOrEqual(30);
        expect(r.right, `${label} ${el.dataset.testid} unclipped`).toBeLessThanOrEqual(
          controlsRect.right + 0.5,
        );
      }

      const sendRect = sendEl.getBoundingClientRect();
      expect(Math.round(sendRect.width), `${label} send width`).toBe(32);
      expect(Math.round(sendRect.height), `${label} send height`).toBe(32);
      expect(
        parseFloat(sendStyle.borderTopLeftRadius),
        `${label} send circular`,
      ).toBeGreaterThanOrEqual(16);

      const allButtons = [addEl, ...controlEls, voiceEl, sendEl];
      const centers = allButtons.map((el) => {
        const r = el.getBoundingClientRect();
        return r.top + r.height / 2;
      });
      const maxDelta = Math.max(...centers) - Math.min(...centers);
      expect(maxDelta, `${label} vertical centerline alignment`).toBeLessThanOrEqual(1);
    }
  } finally {
    html.classList.toggle("light", hadLight);
    html.classList.toggle("dark", hadDark);
    if (!hadCompact) html.removeAttribute("data-compact-layout");
    if (previousTheme === null) html.removeAttribute("data-theme");
    else html.setAttribute("data-theme", previousTheme);
  }
});

it("keeps the collapsed launcher add and the compact mode toggle on one control line", () => {
  const html = document.documentElement;
  const previousTheme = html.getAttribute("data-theme");
  const hadCompact = html.hasAttribute("data-compact-layout");
  const hadDark = html.classList.contains("dark");
  const hadLight = html.classList.contains("light");

  html.setAttribute("data-compact-layout", "");
  html.setAttribute("data-theme", "dark");
  html.classList.add("dark");
  html.classList.remove("light");

  const launcher = (expanded: boolean) => (
    <div
      className="m-compose-dock"
      data-expanded={expanded ? "" : undefined}
      style={{ width: 301 }}
    >
      <div className="m-compose-bubble">
        <div className="m-draft">
          <div data-draft-composer="">
            <div
              data-draft-controls=""
              style={{
                display: "flex",
                height: 44,
                alignItems: "center",
                justifyContent: "flex-end",
              }}
            >
              <button
                type="button"
                aria-label="Chat"
                data-slot="button"
                data-testid="presentation-toggle"
                className="button button--sm button--ghost poracode-presentation-toggle"
              >
                <span style={{ display: "inline-block", width: 12, height: 12 }} />
                <span>Chat</span>
              </button>
            </div>
            <div className="poracode-composer-shell">
              <div data-composer-input-anchor="">
                <div className="poracode-mention-input" data-testid="input">
                  Plan, ask, build...
                </div>
              </div>
              <div className="poracode-composer-collapsed-add" data-testid="add-wrapper">
                <button
                  type="button"
                  aria-label="Add attachment or capability"
                  data-slot="button"
                  data-testid="collapsed-add"
                  className="button button--icon-only button--sm button--ghost poracode-composer-add-menu"
                >
                  <span style={{ display: "inline-block", width: 16, height: 16 }} />
                </button>
              </div>
              <button
                type="button"
                className="m-compose-tap"
                aria-label="Open composer"
                data-testid="tap"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  try {
    const view = render(launcher(false));
    const shell = view.container.querySelector<HTMLElement>(".poracode-composer-shell")!;
    const input = view.getByTestId("input");
    const addWrapper = view.getByTestId("add-wrapper");
    const add = view.getByTestId("collapsed-add");
    const tap = view.getByTestId("tap");
    const toggle = view.getByTestId("presentation-toggle");

    const addWrapperStyle = getComputedStyle(addWrapper);
    const addStyle = getComputedStyle(add);
    const addRect = add.getBoundingClientRect();
    const shellRect = shell.getBoundingClientRect();
    const inputRect = input.getBoundingClientRect();
    const tapStyle = getComputedStyle(tap);

    expect(addWrapperStyle.display, "collapsed + is visible").toBe("flex");
    expect(addWrapperStyle.position).toBe("absolute");
    expect(
      Number(addWrapperStyle.zIndex),
      "collapsed + sits above the tap overlay",
    ).toBeGreaterThan(Number(tapStyle.zIndex));
    expect(Math.round(addRect.width), "collapsed + width").toBe(32);
    expect(Math.round(addRect.height), "collapsed + height").toBe(32);
    expect(parseFloat(addStyle.borderTopLeftRadius), "collapsed + circular").toBeGreaterThanOrEqual(
      16,
    );
    expect(readCssRgba(addStyle.backgroundColor)[3], "collapsed + surface tint").toBeGreaterThan(0);
    expect(addRect.left - shellRect.left, "collapsed + leading inset").toBeCloseTo(5, 0);
    expect(
      Math.abs(addRect.top + addRect.height / 2 - (inputRect.top + inputRect.height / 2)),
      "collapsed + centered in the pill",
    ).toBeLessThanOrEqual(1);
    expect(getComputedStyle(input).paddingLeft, "input clears the +").toBe("45px");

    const toggleStyle = getComputedStyle(toggle);
    const toggleRect = toggle.getBoundingClientRect();
    expect(Math.round(toggleRect.height), "compact mode toggle height").toBe(24);
    expect(parseFloat(toggleStyle.minHeight), "compact mode toggle min-height").toBe(24);
    expect(parseFloat(toggleStyle.borderTopLeftRadius), "compact mode toggle radius").toBe(8);
    expect(parseFloat(toggleStyle.paddingLeft), "compact mode toggle padding").toBe(8);
    expect(readCssRgba(toggleStyle.backgroundColor)[3], "toggle surface tint").toBeGreaterThan(0);

    view.rerender(launcher(true));
    expect(
      getComputedStyle(view.getByTestId("add-wrapper")).display,
      "expanded composer hides the launcher +",
    ).toBe("none");
  } finally {
    html.classList.toggle("light", hadLight);
    html.classList.toggle("dark", hadDark);
    if (!hadCompact) html.removeAttribute("data-compact-layout");
    if (previousTheme === null) html.removeAttribute("data-theme");
    else html.setAttribute("data-theme", previousTheme);
  }
});

it("keeps the collapsed thread launcher + clickable above the glass stacking context", () => {
  const html = document.documentElement;
  const previousTheme = html.getAttribute("data-theme");
  const hadCompact = html.hasAttribute("data-compact-layout");
  const hadDark = html.classList.contains("dark");
  const hadLight = html.classList.contains("light");

  html.setAttribute("data-compact-layout", "");
  html.setAttribute("data-theme", "dark");
  html.classList.add("dark");
  html.classList.remove("light");

  try {
    const view = render(
      <div className="m-thread-compose-dock" style={{ width: 344 }}>
        <div className="m-compose-bubble">
          <div className="poracode-composer-shell" data-testid="thread-shell">
            <div data-composer-input-anchor="">
              <div className="poracode-mention-input">Plan, ask, build…</div>
            </div>
            <div className="poracode-composer-collapsed-add">
              <button
                type="button"
                aria-label="Add attachment or capability"
                data-slot="button"
                data-testid="thread-add"
                className="button button--icon-only button--sm button--ghost poracode-composer-add-menu"
              >
                <span style={{ display: "inline-block", width: 16, height: 16 }} />
              </button>
            </div>
          </div>
          <button
            type="button"
            className="m-compose-tap"
            aria-label="Open composer"
            data-testid="thread-tap"
          />
        </div>
      </div>,
    );

    const shell = view.getByTestId("thread-shell");
    const bubble = shell.closest<HTMLElement>(".m-compose-bubble")!;
    const shellStyle = getComputedStyle(shell);
    const bubbleStyle = getComputedStyle(bubble);
    const add = view.getByTestId("thread-add");
    const tap = view.getByTestId("thread-tap");

    // The outer .m-compose-bubble owns the frosted glass blur so the inner
    // shell stays transparent and never blurs .m-compose-summary underneath,
    // while raising the shell's z-index keeps the launcher + and trailing controls
    // clickable above the tap overlay.
    expect(bubbleStyle.backdropFilter, "collapsed bubble owns its glass blur").toContain("blur");
    expect(shellStyle.backdropFilter, "collapsed thread shell does not double-blur").toBe("none");
    expect(Number(shellStyle.zIndex), "collapsed thread shell outranks the tap").toBeGreaterThan(
      Number(getComputedStyle(tap).zIndex),
    );

    const addRect = add.getBoundingClientRect();
    const hit = document.elementFromPoint(
      addRect.left + rectMid(addRect.width),
      addRect.top + rectMid(addRect.height),
    );
    expect(hit?.closest(".poracode-composer-add-menu"), "the + owns its own tap").toBe(add);
  } finally {
    html.classList.toggle("light", hadLight);
    html.classList.toggle("dark", hadDark);
    if (!hadCompact) html.removeAttribute("data-compact-layout");
    if (previousTheme === null) html.removeAttribute("data-theme");
    else html.setAttribute("data-theme", previousTheme);
  }
});

function rectMid(size: number) {
  return size / 2;
}

it("keeps stopPending disabled stop button visible and keeps toolbar visible while collapsing to compact content", () => {
  const html = document.documentElement;
  const previousTheme = html.getAttribute("data-theme");
  const hadCompact = html.hasAttribute("data-compact-layout");

  html.setAttribute("data-compact-layout", "");
  html.setAttribute("data-theme", "dark");

  try {
    const view = render(
      <div
        className="m-thread-compose-dock"
        data-thread-working=""
        data-collapsing=""
        data-compact-content=""
        style={{ width: 344 }}
      >
        <div className="m-compose-bubble">
          <div className="poracode-composer-shell">
            <div data-composer-input-anchor="" />
            <div className="poracode-composer-toolbar" data-testid="toolbar">
              <div className="poracode-composer-actions">
                <div data-composer-voice="">
                  <button type="button" data-slot="button" aria-label="Voice">
                    <span style={{ display: "inline-block", width: 16, height: 16 }} />
                  </button>
                </div>
                <button
                  type="button"
                  disabled
                  data-slot="button"
                  data-testid="stop-pending"
                  className="poracode-composer-send"
                  aria-label="Stopping"
                >
                  <span style={{ display: "inline-block", width: 16, height: 16 }} />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>,
    );

    expect(getComputedStyle(view.getByTestId("stop-pending")).display).not.toBe("none");
    expect(getComputedStyle(view.getByTestId("toolbar")).opacity).toBe("1");
  } finally {
    if (!hadCompact) html.removeAttribute("data-compact-layout");
    if (previousTheme === null) html.removeAttribute("data-theme");
    else html.setAttribute("data-theme", previousTheme);
  }
});

it("caps a phone composer to one line only while it is a thread's collapsed pill", () => {
  const html = document.documentElement;
  const hadCompact = html.hasAttribute("data-compact-layout");
  html.setAttribute("data-compact-layout", "");
  const input = (testId: string) => (
    <div className="poracode-composer-shell">
      <div data-composer-input-anchor="" data-testid={testId}>
        <div style={{ height: 100 }} />
      </div>
    </div>
  );
  try {
    const { getByTestId } = render(
      <>
        {input("page")}
        <div className="m-compose-dock" data-expanded="">
          <div className="m-compose-bubble">{input("home")}</div>
        </div>
        <div className="m-thread-compose-dock" data-expanded="">
          {input("thread")}
        </div>
        <div className="m-thread-compose-dock">{input("pill")}</div>
      </>,
    );
    const height = (testId: string) => getByTestId(testId).getBoundingClientRect().height;
    expect(height("page")).toBe(100);
    expect(height("home")).toBe(100);
    expect(height("thread")).toBe(100);
    expect(height("pill")).toBeLessThan(50);
  } finally {
    if (!hadCompact) html.removeAttribute("data-compact-layout");
  }
});
