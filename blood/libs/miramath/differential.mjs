import assert from "node:assert/strict";
import * as katex from "katex";
import { engine } from "./benchmarks/model.mjs";
import { formulas, malformed, regressions } from "./benchmarks/corpus.mjs";
import { oracle, bounds, shape, identifiers } from "./benchmarks/reference.mjs";

const m = engine();
let trapped = false;
try {
  assert.equal(katex.version, "0.19.1");
  const refs = formulas.concat(regressions).map(oracle);
  const layouts = refs.map((ref) => m.draw(ref.tex, ref.displayMode));
  const metrics = await bounds(refs, layouts);
  const errors = [];
  const deltas = [[], [], []];
  const worst = [];
  for (const [i, ref] of refs.entries()) {
    const { tex, displayMode: display, expected } = ref;
    const result = layouts[i];
    const signature = shape(result);
    const letters = identifiers(
      result.commands
        .filter((c) => c.kind === 1)
        .map((c) => String.fromCodePoint(c.code))
        .join(""),
    );
    if (result.status !== 0 || signature !== expected || letters !== ref.letters) {
      errors.push({
        tex,
        display,
        status: result.status,
        signature,
        expected,
        letters,
        wanted: ref.letters,
      });
    }
    const actual = [result.width, result.ascent, result.descent];
    const delta = actual.map((v, j) => Math.abs(v - metrics[i][j]));
    delta.forEach((v, j) => deltas[j].push(v));
    worst.push({ tex, display, actual, ref: metrics[i], delta });
    for (const op of result.commands) {
      assert.ok(Object.values(op).every(Number.isFinite), tex);
      if (op.kind === 1) {
        assert.ok(op.y >= -0.5 && op.y <= result.ascent + result.descent + 0.5, tex);
      }
    }
  }
  for (const tex of malformed) {
    const html = katex.renderToString(tex, {
      throwOnError: false,
      trust: false,
      strict: "ignore",
      maxExpand: 256,
    });
    assert.ok(html.includes('class="katex-error"'), tex);
    const result = m.draw(tex);
    assert.equal(result.status, 1, tex);
    assert.equal(String.fromCodePoint(...result.commands.map((op) => op.code)), tex);
  }
  const distribution = deltas.map((d, i) => {
    d.sort((a, b) => a - b);
    return {
      metric: ["width", "ascent", "descent"][i],
      median: d[Math.floor(d.length / 2)],
      p95: d[Math.floor(d.length * 0.95)],
      max: d.at(-1),
    };
  });
  console.table(distribution);
  if (errors.length || process.env.DETAIL) console.log(JSON.stringify({ errors, worst }));
  assert.deepEqual(errors, []);
  for (const { metric, median, p95, max } of distribution) {
    const width = metric === "width";
    assert.ok(
      median < 0.005 && p95 < (width ? 0.025 : 0.005) && max < (width ? 0.1 : 0.02),
      metric,
    );
  }
  console.log(
    refs.length +
      " KaTeX structure and Chromium geometry checks, " +
      malformed.length +
      " error fallbacks",
  );
} catch (err) {
  trapped = err instanceof WebAssembly.RuntimeError;
  throw err;
} finally {
  m.close(trapped);
}
