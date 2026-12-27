import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  loadTerminalFaces,
  setCanvasFont,
  terminalMetrics,
} from "../packages/app_web/browser/terminal-measure.js";

const settings = {
  terminal: '"Garden Mono", "Geist Mono", monospace',
  terminalFamily: '"Garden Mono"',
  terminalAgentSize: 14,
  terminalPanelSize: 12,
};

await test("selected and fallback terminal families load normal and bold despite synchronous and asynchronous failure", async () => {
  const calls = [];
  await loadTerminalFaces(
    {
      load: async (name) => {
        calls.push(name);
        return [];
      },
    },
    '"My Mono"',
    14,
  );
  assert.deepEqual(calls, [
    '14px "My Mono"',
    '700 14px "My Mono"',
    '14px "Geist Mono"',
    '700 14px "Geist Mono"',
  ]);
  let failed = 0;
  await loadTerminalFaces(
    {
      load: () => {
        failed++;
        throw Error("unsupported");
      },
    },
    '"Missing"',
    12,
  );
  await loadTerminalFaces(
    {
      async load() {
        failed++;
        throw Error("unavailable");
      },
    },
    "",
    12,
  );
  assert.equal(failed, 6);
  await loadTerminalFaces(undefined, "", 12);
});

await test("a cached font can be remeasured without invoking the terminal or issuing any PTY commands", async () => {
  const grants = [],
    writes = [],
    pitches = [];
  let changed = 0;
  const ink = {
    get font() {
      return "13px system-ui";
    },
    set font(v) {
      writes.push(v);
    },
    measureText(s) {
      return { width: (currentSize() + changed) * s.length * 0.6 };
    },
  };
  function currentSize() {
    return parseInt(writes.at(-1), 10);
  }
  const metrics = terminalMetrics(ink, { load: async (name) => grants.push(name) }, (...v) =>
    pitches.push(v),
  );
  await metrics.select(settings);
  assert.deepEqual(pitches, [[14, 12, 8.4, 7.2]]);
  assert.equal(grants.length, 8);
  assert.deepEqual(writes.slice(0, 2), ["14px monospace", "14px " + settings.terminal]);
  await metrics.select({ ...settings });
  assert.equal(pitches.length, 1);
  changed = 1;
  await metrics.select(settings, true);
  assert.deepEqual(pitches[1], [14, 12, 9, 7.8]);
  assert.deepEqual(writes.slice(-3), [
    "12px monospace",
    "12px " + settings.terminal,
    "13px system-ui",
  ]);
  metrics.close();
});

await test("terminal face resolution drops late selection and closed-surface completions", async () => {
  const pending = [],
    published = [];
  const fonts = {
    load: (name) =>
      name.includes("Garden Mono")
        ? new Promise((resolve) => pending.push(resolve))
        : Promise.resolve(),
  };
  const ink = { font: "13px system-ui", measureText: () => ({ width: 75 }) };
  const metrics = terminalMetrics(ink, fonts, (...args) => published.push(args));
  const stale = metrics.select(settings);
  await metrics.select({ ...settings, terminal: '"New", monospace', terminalFamily: '"New"' });
  pending.splice(0).forEach((done) => done());
  await stale;
  assert.deepEqual(published, [[14, 12, 7.5, 7.5]]);
  const last = metrics.select(settings);
  metrics.close();
  await Promise.resolve();
  pending.splice(0).forEach((done) => done());
  await last;
  assert.equal(published.length, 1);
});

for (const strict of [false, true])
  await test(
    "canvas fonts keep the public setter intact when whitespace is " +
      (strict ? "rejected" : "supported"),
    () => {
      class Canvas {
        #value = "12px system-ui";
        get font() {
          return this.#value;
        }
        set font(v) {
          if (strict && v.trimStart() !== v) return;
          this.#value = v.trim();
        }
      }
      const set = Object.getOwnPropertyDescriptor(Canvas.prototype, "font").set;
      const ctx = new Canvas();
      setCanvasFont(ctx, "    20px monospace");
      assert.equal(ctx.font, "20px monospace");
      assert.equal(Object.getOwnPropertyDescriptor(Canvas.prototype, "font").set, set);
    },
  );

await test("strict canvas and offscreen setters receive normal and italic CSS exactly once without double wrapping", () => {
  function strictContext() {
    return class Strict {
      #font = "10px sans-serif";
      get font() {
        return this.#font;
      }
      set font(v) {
        if (!/^\s/.test(v)) this.#font = v;
      }
    };
  }
  const Canvas = strictContext(),
    Offscreen = strictContext();
  const original = Object.getOwnPropertyDescriptor(Canvas.prototype, "font").set;
  const ctx = new Canvas();
  setCanvasFont(ctx, " normal 24px 'Geist Mono', monospace");
  assert.equal(ctx.font, "normal 24px 'Geist Mono', monospace");
  setCanvasFont(ctx, "italic bold 24px 'Geist Mono', monospace");
  assert.equal(ctx.font, "italic bold 24px 'Geist Mono', monospace");
  const second = new Offscreen();
  setCanvasFont(second, " bold 24px monospace");
  assert.equal(second.font, "bold 24px monospace");
  assert.equal(Object.getOwnPropertyDescriptor(Canvas.prototype, "font").set, original);
});
