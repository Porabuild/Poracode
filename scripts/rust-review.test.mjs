import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewAddedLines } from "./rust-review.mjs";

void test("reports only added production Rust lines with their new line numbers", () => {
  const diff = [
    "diff --git a/native/hostd/src/main.rs b/native/hostd/src/main.rs",
    "--- a/native/hostd/src/main.rs",
    "+++ b/native/hostd/src/main.rs",
    "@@ -8,2 +8,3 @@",
    "-thread::spawn(old);",
    "+let (tx, rx) = mpsc::unbounded_channel();",
    "+thread::spawn(work);",
    "+let x = 1;",
    "@@ -20 +21 @@",
    "-old();",
    "+Box::leak(value);",
    "diff --git a/native/hostd/tests/test.rs b/native/hostd/tests/test.rs",
    "+++ b/native/hostd/tests/test.rs",
    "@@ -0,0 +1 @@",
    "+thread::spawn(work);",
    "+++ b/native/quality/src/lib.rs",
    "@@ -0,0 +1 @@",
    "+thread::spawn(work);",
    "diff --git a/src/file.ts b/src/file.ts",
    "+++ b/src/file.ts",
    "@@ -0,0 +1 @@",
    "+Box::leak(value);",
  ].join("\n");
  assert.deepEqual(reviewAddedLines(diff), [
    { path: "native/hostd/src/main.rs", line: 8, advice: "Check queue growth and backpressure." },
    {
      path: "native/hostd/src/main.rs",
      line: 9,
      advice: "Check task ownership, cancellation and joining.",
    },
    { path: "native/hostd/src/main.rs", line: 21, advice: "Check allocation lifetime." },
  ]);
});

void test("reports resource signals without treating them as errors", () => {
  const diff = [
    "+++ b/native/example/src/lib.rs",
    "@@ -0,0 +1,4 @@",
    "+let (tx, rx) = mpsc::channel();",
    "+reader.read_to_end(&mut bytes);",
    "+tokio::time::sleep(duration).await;",
    "+let shared: Arc<Mutex<State>> = state;",
  ].join("\n");
  assert.deepEqual(
    reviewAddedLines(diff).map(({ line }) => line),
    [1, 2, 3, 4],
  );
});
