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

function blocked(...lines) {
  const diff = [
    "+++ b/native/example/src/lib.rs",
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join("\n");
  return reviewAddedLines(diff)
    .filter(({ blocking }) => blocking)
    .map(({ line }) => line);
}

void test("blocks default-sized file readers", () => {
  assert.deepEqual(
    blocked(
      "let mut reader = BufReader::new(file.take(size));",
      "let reader = std::io::BufReader::new(File::open(path)?);",
      "let reader = BufReader::new(&mut log_file);",
    ),
    [1, 2, 3],
  );
});

void test("allows pipes, sized readers and reasoned exceptions", () => {
  assert.deepEqual(
    blocked(
      "let mut reader = BufReader::new(stdout);",
      "let reader = BufReader::with_capacity(64 * 1024, file);",
      "let reader = BufReader::new(file); // perf-ok: reads one short header line",
      "// perf-ok: the header is a single short line",
      "let mut reader = BufReader::new(file);",
    ),
    [],
  );
  // An exception needs a reason and covers only the next line.
  assert.deepEqual(
    blocked(
      "// perf-ok:",
      "let a = BufReader::new(file);",
      "// perf-ok: short header",
      "let b = BufReader::new(file);",
      "let c = BufReader::new(file);",
    ),
    [2, 5],
  );
});

void test("accepts an unchanged exception comment above a changed line", () => {
  const diff = (comment) =>
    [
      "+++ b/native/example/src/lib.rs",
      "@@ -7,3 +7,3 @@",
      ` ${comment}`,
      "-let reader = BufReader::new(file);",
      "+let mut reader = BufReader::new(file);",
      " reader.read_line(&mut header)?;",
    ].join("\n");
  assert.deepEqual(reviewAddedLines(diff("// perf-ok: the header is a single short line")), []);
  assert.deepEqual(
    reviewAddedLines(diff("let path = header_path();")).map(({ line }) => line),
    [8],
  );
});

void test("warns about full JSON parses of lines without blocking them", () => {
  const lines = [
    "+++ b/native/example/src/lib.rs",
    "@@ -0,0 +1,4 @@",
    "+let value = serde_json::from_str::<Value>(line.trim())?;",
    "+let row: Value = serde_json::from_slice(&raw_line)?;",
    "+let config: Value = serde_json::from_str(&text)?;",
    "+let record = serde_json::from_str::<UsageRecord>(&line)?;",
  ];
  const findings = reviewAddedLines(lines.join("\n"));
  assert.deepEqual(
    findings.map(({ line }) => line),
    [1, 2],
  );
  assert.ok(findings.every(({ blocking }) => !blocking));
});
