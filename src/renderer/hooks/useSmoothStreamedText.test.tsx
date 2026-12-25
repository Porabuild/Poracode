import { Activity } from "react";
import { act, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaneVisibility } from "@/renderer/paneVisibility";
import { installFakeFrameClock, type FakeFrameClock } from "@/renderer/testUtils/fakeFrameClock";
import { advanceStreamReveal, INITIAL_STREAM_REVEAL_RATE } from "@/shared/streamReveal";
import { readStreamRevealProgress } from "./streamRevealProgress";
import { useSmoothStreamedText } from "./useSmoothStreamedText";

function mediaQueryList(query: string, matches: boolean): MediaQueryList {
  return {
    matches,
    media: query,
    onchange: null,
    addEventListener: vi.fn<MediaQueryList["addEventListener"]>(),
    removeEventListener: vi.fn<MediaQueryList["removeEventListener"]>(),
    addListener: vi.fn<MediaQueryList["addListener"]>(),
    removeListener: vi.fn<MediaQueryList["removeListener"]>(),
    dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
  };
}

describe("useSmoothStreamedText", () => {
  let frameClock: FakeFrameClock;

  beforeEach(() => {
    frameClock = installFakeFrameClock();
    vi.spyOn(window, "matchMedia").mockImplementation((query) => mediaQueryList(query, false));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const flushFrame = (now: number) => frameClock.flushFrame(now);
  const frames = {
    get size() {
      return frameClock.frameCount();
    },
  };
  const timers = {
    get size() {
      return frameClock.timerCount();
    },
  };

  it("does not query reduced motion when text is not streaming", () => {
    renderHook(() => useSmoothStreamedText("Complete", false));

    expect(window.matchMedia).not.toHaveBeenCalled();
  });

  it("reuses one reduced-motion query throughout a stream", () => {
    const initial = "Ready: ";
    const { rerender } = renderHook(({ text }) => useSmoothStreamedText(text, true), {
      initialProps: { text: initial },
    });

    rerender({ text: `${initial}${"streamed text ".repeat(20)}` });
    for (let frame = 0; frame < 8; frame += 1) flushFrame(1_000 + frame * 16);

    expect(window.matchMedia).toHaveBeenCalledTimes(1);
  });

  it("reveals appended streaming text progressively across animation frames", () => {
    const initial = "Ready: ";
    const target = `${initial}${"streamed text ".repeat(20)}`;
    const { result, rerender } = renderHook(
      ({ text, streaming }) => useSmoothStreamedText(text, streaming),
      { initialProps: { text: initial, streaming: true } },
    );

    rerender({ text: target, streaming: true });
    expect(result.current).toBe(initial);

    const lengths: number[] = [];
    for (let frame = 0; frame < 8; frame += 1) {
      flushFrame(1_000 + frame * 16);
      lengths.push(result.current.length);
    }

    expect(lengths.some((length) => length > initial.length && length < target.length)).toBe(true);
    expect(lengths.every((length, index) => index === 0 || length >= lengths[index - 1]!)).toBe(
      true,
    );

    for (let frame = 8; frame < 80 && frames.size > 0; frame += 1) {
      flushFrame(1_000 + frame * 16);
    }
    expect(result.current).toBe(target);
  });

  it.each([60, 120, 144, 165, 240, 360])(
    "caps reveal at 60 updates per second on a %i Hz display without cadence drift",
    (refreshRate) => {
      const target = `A${"x".repeat(10_000)}`;
      const { result, rerender } = renderHook(
        ({ text }) => useSmoothStreamedText(text, true, 1_000 / 60),
        { initialProps: { text: "A" } },
      );
      rerender({ text: target });

      let previous = result.current;
      let emissions = 0;
      for (let frame = 0; frame < refreshRate * 2; frame += 1) {
        flushFrame(Math.round((1_000 + (frame * 1_000) / refreshRate) * 100) / 100);
        expect(result.current.length).toBeGreaterThanOrEqual(previous.length);
        expect(target.startsWith(result.current)).toBe(true);
        if (result.current !== previous) emissions += 1;
        previous = result.current;
      }

      expect(emissions).toBe(120);
      expect(result.current.length).toBeLessThan(target.length);
    },
  );

  it.each([
    { intervalMs: 55, maxRafCalls: 48, minEmissions: 15 },
    { intervalMs: 1_000, maxRafCalls: 3, minEmissions: 1 },
  ])(
    "sleeps with setTimeout instead of spinning 360 Hz rAF for minEmitIntervalMs=$intervalMs",
    ({ intervalMs, maxRafCalls, minEmissions }) => {
      const target = `A${"x".repeat(10_000)}`;
      const { result, rerender } = renderHook(
        ({ text }) => useSmoothStreamedText(text, true, intervalMs),
        { initialProps: { text: "A" } },
      );
      rerender({ text: target });

      let previous = result.current;
      const emissionStates: Array<{ timers: number; frames: number }> = [];
      for (let frame = 0; frame < 360; frame += 1) {
        flushFrame(Math.round((1_000 + (frame * 1_000) / 360) * 100) / 100);
        if (result.current !== previous) {
          emissionStates.push({ timers: timers.size, frames: frames.size });
        }
        previous = result.current;
      }

      expect(emissionStates.length).toBeGreaterThanOrEqual(minEmissions);
      // Frame 0 of short cadences (<= 60 ms) takes one measurement frame before sleeping.
      const checkedStates = intervalMs <= 60 ? emissionStates.slice(1) : emissionStates;
      expect(checkedStates.length).toBeGreaterThanOrEqual(Math.max(1, minEmissions - 1));
      expect(checkedStates.every((s) => s.timers === 1 && s.frames === 0)).toBe(true);
      expect(frameClock.rafCallCount()).toBeLessThanOrEqual(maxRafCalls);
    },
  );

  it("does not double-advance reveal when chunks arrive while sleeping on a slow cadence", () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const chunk = "x".repeat(500);
    let text = chunk;

    const sleepRun = renderHook(({ t }) => useSmoothStreamedText(t, true, 1_000), {
      initialProps: { t: "A" },
    });
    sleepRun.rerender({ t: text });
    flushFrame(now);
    for (let step = 1; step <= 4; step += 1) {
      now = 1_000 + step * 200;
      text += chunk;
      sleepRun.rerender({ t: text });
    }
    now = 2_000;
    flushFrame(now);
    const sleptLength = sleepRun.result.current.length;

    // Reset clock and compare against a single uninterrupted wake tick with the same final text.
    now = 1_000;
    const singleRun = renderHook(({ t }) => useSmoothStreamedText(t, true, 1_000), {
      initialProps: { t: "A" },
    });
    singleRun.rerender({ t: text });
    flushFrame(now);
    now = 2_000;
    flushFrame(now);
    const singleLength = singleRun.result.current.length;

    expect(sleptLength).toBeLessThanOrEqual(singleLength);
  });

  it("stops scheduling frames or timers immediately once caught up", () => {
    const initial = "Start ";
    const target = `${initial}done.`;
    const { result, rerender } = renderHook(({ text }) => useSmoothStreamedText(text, true, 16), {
      initialProps: { text: initial },
    });
    rerender({ text: target });
    for (let frame = 0; frame < 120 && (frames.size > 0 || timers.size > 0); frame += 1) {
      flushFrame(1_000 + frame * 16);
    }
    expect(result.current).toBe(target);
    expect(frames.size).toBe(0);
    expect(timers.size).toBe(0);
  });

  it("respects the cadence after a zero timestamp", () => {
    const { result, rerender } = renderHook(
      ({ text }) => useSmoothStreamedText(text, true, 1_000 / 60),
      { initialProps: { text: "A" } },
    );
    rerender({ text: `A${"x".repeat(5_000)}` });
    flushFrame(0);
    const first = result.current;
    flushFrame(4.17);
    expect(result.current).toBe(first);
    flushFrame(16.67);
    expect(result.current.length).toBeGreaterThan(first.length);
  });

  it.each([144, 240, 360])(
    "keeps the same 55ms reveal sequence with fewer frame requests at %i Hz",
    (hz) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let clock = 0;
      vi.spyOn(performance, "now").mockImplementation(() => clock);
      const { result, rerender, unmount } = renderHook(
        ({ text }) => useSmoothStreamedText(text, true, 55),
        { initialProps: { text: "A" } },
      );
      try {
        const target = "A".repeat(10_000);
        rerender({ text: target });
        let state = { shown: 1, velocity: 0, arrivalRate: INITIAL_STREAM_REVEAL_RATE };
        let visible = 1;
        let deadline = 0;
        let callbacks = 0;
        for (let frame = 0; frame < hz; frame++) {
          const now = (frame * 1_000) / hz;
          vi.advanceTimersByTime(Math.floor(now) - Math.floor(clock));
          clock = now;
          state = advanceStreamReveal(state, target.length, frame === 0 ? 0.016 : 1 / hz);
          if (now + 0.5 >= deadline) {
            visible = Math.floor(state.shown);
            deadline += 55;
          }
          callbacks += frames.size;
          flushFrame(now);
          expect(result.current).toBe(target.slice(0, visible));
        }
        expect(callbacks).toBeLessThan(hz * 0.75);
      } finally {
        unmount();
        vi.useRealTimers();
      }
    },
  );

  it.each([31, 39])("does not reveal a burst arriving at %i ms retroactively", (arrival) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let clock = 100;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const { result, rerender, unmount } = renderHook(
      ({ text }) => useSmoothStreamedText(text, true, 55),
      { initialProps: { text: "A" } },
    );
    try {
      const first = "A".repeat(200);
      const burst = first + "B".repeat(10_000);
      rerender({ text: first });
      let state = advanceStreamReveal(
        { shown: 1, velocity: 0, arrivalRate: INITIAL_STREAM_REVEAL_RATE },
        first.length,
        0.016,
      );
      flushFrame(clock);
      for (let ms = 1; ms <= 55; ms++) {
        clock++;
        vi.advanceTimersByTime(1);
        if (ms === arrival) {
          rerender({ text: burst });
          state.arrivalRate = 2_500;
        }
        if (ms % 5 === 0) {
          state = advanceStreamReveal(state, ms < arrival ? first.length : burst.length, 0.005);
          flushFrame(clock);
        }
      }
      expect(result.current).toBe(burst.slice(0, Math.floor(state.shown)));
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it("skips missed emission slots instead of bursting after a delayed frame", () => {
    const { result, rerender } = renderHook(
      ({ text }) => useSmoothStreamedText(text, true, 1_000 / 60),
      { initialProps: { text: "A" } },
    );
    rerender({ text: `A${"x".repeat(5_000)}` });
    flushFrame(1_000);
    flushFrame(1_100);
    const delayed = result.current;
    flushFrame(1_104);
    expect(result.current).toBe(delayed);
    flushFrame(1_116.67);
    expect(result.current.length).toBeGreaterThan(delayed.length);
  });

  describe("pending high-refresh wake", () => {
    const target = "A".repeat(10_000);

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(performance, "now").mockReturnValue(4);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    function renderPendingStream() {
      const hook = renderHook(
        ({ text, streaming, interval }) => useSmoothStreamedText(text, streaming, interval),
        { initialProps: { text: "A", streaming: true, interval: 55 } },
      );
      hook.rerender({ text: target, streaming: true, interval: 55 });
      flushFrame(0);
      flushFrame(4);
      expect(frames.size).toBe(0);
      expect(vi.getTimerCount()).toBe(1);
      return hook;
    }

    it.each([
      { text: target, streaming: false, action: "completion" },
      { text: "New", streaming: true, action: "replacement" },
    ])("cancels on $action", ({ text, streaming }) => {
      const { result, rerender } = renderPendingStream();
      rerender({ text, streaming, interval: 55 });
      expect(result.current).toBe(text);
      expect(vi.getTimerCount()).toBe(0);
      expect(frames.size).toBe(0);
    });

    it("cancels when hidden", () => {
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      renderPendingStream();
      visibility.mockReturnValue("hidden");
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(vi.getTimerCount()).toBe(0);
      expect(frames.size).toBe(0);
    });

    it("cancels on unmount", () => {
      renderPendingStream().unmount();
      expect(vi.getTimerCount()).toBe(0);
      expect(frames.size).toBe(0);
    });

    it("resumes on the next frame when the cadence changes", () => {
      const { result, rerender } = renderPendingStream();
      const previous = result.current;
      rerender({ text: target, streaming: true, interval: 0 });
      expect(vi.getTimerCount()).toBe(0);
      expect(frames.size).toBe(1);
      flushFrame(8);
      expect(result.current.length).toBeGreaterThan(previous.length);
    });
  });

  it("applies cadence changes without waiting for the previous deadline", () => {
    const target = `A${"x".repeat(5_000)}`;
    const { result, rerender } = renderHook(
      ({ text, interval }) => useSmoothStreamedText(text, true, interval),
      { initialProps: { text: "A", interval: 1_000 } },
    );
    rerender({ text: target, interval: 1_000 });
    flushFrame(1_000);
    const first = result.current;
    flushFrame(1_016);
    expect(result.current).toBe(first);

    rerender({ text: target, interval: 1_000 / 60 });
    flushFrame(1_032);
    expect(result.current.length).toBeGreaterThan(first.length);
    const faster = result.current;
    flushFrame(1_040);
    expect(result.current).toBe(faster);
    flushFrame(1_048.67);
    expect(result.current.length).toBeGreaterThan(faster.length);
  });

  it("limits DOM updates for a long stream and flushes on completion", () => {
    const target = `A${"x".repeat(5_000)}`;
    const { result, rerender } = renderHook(
      ({ text, streaming }) => useSmoothStreamedText(text, streaming, 1_000),
      { initialProps: { text: "A", streaming: true } },
    );

    rerender({ text: target, streaming: true });
    flushFrame(1_000);
    const firstEmission = result.current;
    for (let now = 1_016; now < 2_000; now += 16) flushFrame(now);
    expect(result.current).toBe(firstEmission);

    flushFrame(2_000);
    expect(result.current.length).toBeGreaterThan(firstEmission.length);
    rerender({ text: target, streaming: false });
    expect(result.current).toBe(target);
  });

  it("maintains smooth progressive reveal across multiple incoming streaming chunks", () => {
    let accumulated = "Hello";
    const { result, rerender } = renderHook(
      ({ text, streaming }) => useSmoothStreamedText(text, streaming),
      { initialProps: { text: accumulated, streaming: true } },
    );

    let currentTime = 1_000;
    const revealedCounts: number[] = [];

    // Simulate 4 consecutive chunk arrivals spaced 100ms apart (typical provider streaming cadence)
    for (let chunk = 1; chunk <= 4; chunk += 1) {
      accumulated += ` chunk number ${chunk} with continuous stream words.`;
      rerender({ text: accumulated, streaming: true });

      // Run ~6 animation frames (100ms) between chunks
      for (let frame = 0; frame < 6; frame += 1) {
        currentTime += 16;
        flushFrame(currentTime);
        revealedCounts.push(result.current.length);
      }
    }

    // Monotonically non-decreasing reveal
    expect(
      revealedCounts.every((count, index) => index === 0 || count >= revealedCounts[index - 1]!),
    ).toBe(true);
    // Smoothly progressed without jumping straight to total length on chunk 1
    expect(revealedCounts[5]!).toBeLessThan(accumulated.length);
    expect(revealedCounts[revealedCounts.length - 1]!).toBeGreaterThan(revealedCounts[0]!);
  });

  it.each([0, 1_000 / 60])(
    "shows the full text immediately on completion at cadence %s",
    (interval) => {
      const initial = "Start ";
      const target = `${initial}${"remaining ".repeat(30)}`;
      const { result, rerender } = renderHook(
        ({ text, streaming }) => useSmoothStreamedText(text, streaming, interval),
        { initialProps: { text: initial, streaming: true } },
      );

      rerender({ text: target, streaming: true });
      flushFrame(1_000);
      flushFrame(1_016);
      expect(result.current.length).toBeLessThan(target.length);

      rerender({ text: target, streaming: false });
      expect(result.current).toBe(target);
      expect(frames.size).toBe(0);
    },
  );

  it("finishes a large burst without leaving a one-character tail", () => {
    const initial = "Start ";
    const target = `${initial}${"streamed text ".repeat(300)}`;
    const { result, rerender } = renderHook(
      ({ text, streaming }) => useSmoothStreamedText(text, streaming),
      { initialProps: { text: initial, streaming: true } },
    );

    rerender({ text: target, streaming: true });
    for (let frame = 0; frame < 600 && frames.size > 0; frame += 1) {
      flushFrame(1_000 + frame * 8);
    }

    expect(result.current).toBe(target);
    expect(frames.size).toBe(0);
  });

  it.each([0, 1_000 / 60])("snaps to non-append replacements at cadence %s", (interval) => {
    const { result, rerender } = renderHook(
      ({ text, streaming }) => useSmoothStreamedText(text, streaming, interval),
      { initialProps: { text: "Original", streaming: true } },
    );

    rerender({ text: `Original${" backlog".repeat(20)}`, streaming: true });
    flushFrame(1_000);
    rerender({ text: "Replacement", streaming: true });

    expect(result.current).toBe("Replacement");
    expect(frames.size).toBe(0);
  });

  it.each([0, 1_000 / 60])("does not animate with reduced motion at cadence %s", (interval) => {
    vi.mocked(window.matchMedia).mockImplementation((query) => mediaQueryList(query, true));
    const { result, rerender } = renderHook(
      ({ text, streaming }) => useSmoothStreamedText(text, streaming, interval),
      { initialProps: { text: "Before", streaming: true } },
    );

    rerender({ text: "Before and after", streaming: true });

    expect(result.current).toBe("Before and after");
    expect(frames.size).toBe(0);
  });

  it("cancels its pending frame when unmounted", () => {
    const { rerender, unmount } = renderHook(
      ({ text, streaming }) => useSmoothStreamedText(text, streaming),
      { initialProps: { text: "Before", streaming: true } },
    );

    rerender({ text: `Before${" more".repeat(20)}`, streaming: true });
    expect(frames.size).toBe(1);
    unmount();
    expect(frames.size).toBe(0);
  });

  it("resumes an interrupted reveal after Activity hides and shows the retained row", () => {
    function Row({ text }: { text: string }) {
      return <p data-testid="streamed-row">{useSmoothStreamedText(text, true)}</p>;
    }
    const content = (visible: boolean, text: string) => (
      <Activity mode={visible ? "visible" : "hidden"}>
        <Row text={text} />
      </Activity>
    );
    const view = render(content(true, "Start "));
    const target = `Start ${"remaining text ".repeat(20)}`;
    view.rerender(content(true, target));
    flushFrame(1_000);
    expect(frames.size).toBe(1);
    const row = screen.getByTestId("streamed-row");
    const beforeHide = row.textContent;
    view.rerender(content(false, target));
    expect(frames.size).toBe(0);
    const latest = `${target}Arrived while hidden.`;
    view.rerender(content(false, latest));
    expect(row.textContent).toBe(beforeHide);
    expect(frames.size).toBe(0);
    view.rerender(content(true, latest));
    expect(frames.size).toBe(1);
    for (let frame = 0; frame < 120 && frames.size > 0; frame += 1) {
      flushFrame(2_000 + frame * 16);
    }
    expect(screen.getByTestId("streamed-row")).toBe(row);
    expect(row.textContent).toBe(latest);
  });

  it("does not schedule rAF while document is hidden and catches up fully on return", () => {
    let clock = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);

    const { result, rerender } = renderHook(
      ({ text, streaming }) => useSmoothStreamedText(text, streaming),
      { initialProps: { text: "Start ", streaming: true } },
    );

    visibility = "hidden";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    const target = `Start ${"hidden chunk ".repeat(25)}`;
    rerender({ text: target, streaming: true });
    expect(frames.size).toBe(0);
    expect(result.current).toBe("Start ");

    clock += 5_000;
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(result.current).toBe(target);
    expect(frames.size).toBe(0);
  });

  it("catches up mid-chunk when document returns from hidden and continues smoothly", () => {
    let clock = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);

    const { result, rerender } = renderHook(
      ({ text, streaming }) => useSmoothStreamedText(text, streaming),
      { initialProps: { text: "Start ", streaming: true } },
    );

    visibility = "hidden";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    const firstChunk = `Start ${"first ".repeat(20)}`;
    rerender({ text: firstChunk, streaming: true });
    expect(frames.size).toBe(0);

    clock += 2_000;
    const secondChunk = `${firstChunk}${"second ".repeat(200)}`;
    rerender({ text: secondChunk, streaming: true });
    expect(frames.size).toBe(0);

    clock += 20;
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(result.current.length).toBeGreaterThan(firstChunk.length);
    expect(result.current.length).toBeLessThan(secondChunk.length);
    expect(frames.size).toBe(1);

    for (let frame = 0; frame < 120 && frames.size > 0; frame += 1) {
      clock += 16;
      flushFrame(clock);
    }
    expect(result.current).toBe(secondChunk);
    expect(frames.size).toBe(0);
  });

  it("does not schedule rAF while PaneVisibility is false and catches up when visible", () => {
    let clock = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);

    function Row({ text }: { text: string }) {
      return <p data-testid="pane-row">{useSmoothStreamedText(text, true)}</p>;
    }
    const renderPane = (visible: boolean, text: string) => (
      <PaneVisibility value={visible}>
        <Row text={text} />
      </PaneVisibility>
    );

    const view = render(renderPane(true, "Start "));
    view.rerender(renderPane(false, "Start "));

    const target = `Start ${"pane hidden ".repeat(25)}`;
    view.rerender(renderPane(false, target));
    expect(frames.size).toBe(0);
    expect(screen.getByTestId("pane-row").textContent).toBe("Start ");

    clock += 5_000;
    view.rerender(renderPane(true, target));
    expect(screen.getByTestId("pane-row").textContent).toBe(target);
    expect(frames.size).toBe(0);
  });

  it("catches up across stalled rAF frames without clamping to 50ms", () => {
    let clock = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);

    const { result, rerender } = renderHook(
      ({ text, streaming }) => useSmoothStreamedText(text, streaming),
      { initialProps: { text: "Start ", streaming: true } },
    );

    const target = `Start ${"stalled ".repeat(30)}`;
    rerender({ text: target, streaming: true });
    expect(frames.size).toBe(1);

    clock += 4_000;
    flushFrame(clock);

    expect(result.current).toBe(target);
    expect(frames.size).toBe(0);
  });

  it("catches up immediately when Activity returns to visible after elapsed wall-clock time", () => {
    let clock = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);

    function Row({ text }: { text: string }) {
      return <p data-testid="activity-catchup-row">{useSmoothStreamedText(text, true)}</p>;
    }
    const content = (visible: boolean, text: string) => (
      <Activity mode={visible ? "visible" : "hidden"}>
        <Row text={text} />
      </Activity>
    );

    const view = render(content(true, "Start "));
    const target = `Start ${"activity text ".repeat(25)}`;
    view.rerender(content(true, target));
    flushFrame(clock);
    const row = screen.getByTestId("activity-catchup-row");
    expect(row.textContent!.length).toBeLessThan(target.length);

    view.rerender(content(false, target));
    expect(frames.size).toBe(0);

    clock += 5_000;
    const latest = `${target}Arrived while hidden.`;
    view.rerender(content(true, latest));
    expect(row.textContent).toBe(latest);
    expect(frames.size).toBe(0);
  });

  it("preserves a simultaneous chunk when a keyed stream hides in the same render as PaneVisibility=false", () => {
    let clock = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const progressKey = "keyed-hide-simultaneous";

    function KeyedRow({ text }: { text: string }) {
      return (
        <p data-testid="keyed-pane-row">
          {useSmoothStreamedText(text, true, 0, text, { progressKey })}
        </p>
      );
    }
    const renderPane = (visible: boolean, text: string) => (
      <PaneVisibility value={visible}>
        <KeyedRow text={text} />
      </PaneVisibility>
    );

    const view = render(renderPane(true, "Start "));
    const target = `Start ${"simultaneous chunk ".repeat(25)}`;
    view.rerender(renderPane(false, target));
    expect(frames.size).toBe(0);
    expect(screen.getByTestId("keyed-pane-row").textContent).toBe("Start ");
    expect(readStreamRevealProgress(progressKey, target.length, clock)?.targetLength).toBe(
      target.length,
    );

    clock += 5_000;
    view.rerender(renderPane(true, target));
    expect(screen.getByTestId("keyed-pane-row").textContent).toBe(target);
    expect(frames.size).toBe(0);
  });
});
