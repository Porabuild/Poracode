#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const checks = [
  [/\bunbounded_channel\s*(?:::|\()/u, "Check queue growth and backpressure."],
  [/\b(?:mpsc::)?channel\s*(?:::|\()/u, "Check channel capacity and receiver shutdown."],
  [
    /\b(?:tokio::spawn|thread::spawn|spawn_blocking|std::thread::spawn)\s*\(/u,
    "Check task ownership, cancellation and joining.",
  ],
  [/\bread_to_end\s*\(/u, "Check input size limits and EOF behavior."],
  [/\b(?:thread::sleep|tokio::time::sleep|sleep)\s*\(/u, "Check wakeup frequency and shutdown."],
  [/\bBox::leak\s*\(/u, "Check allocation lifetime."],
  [/\bArc\s*<\s*(?:std::sync::)?Mutex\s*</u, "Check lock scope and contention."],
];

function productionFile(path) {
  return (
    /^native\/.+\.rs$/u.test(path) &&
    !/(?:^|\/)(?:tests|benches|fixtures|target|quality)\/|(?:_tests?|\.tests?)\.rs$/u.test(path)
  );
}

export function reviewAddedLines(diff) {
  const findings = [];
  let path;
  let line = 0;
  for (const entry of diff.split("\n")) {
    if (entry.startsWith("diff --git ")) {
      path = undefined;
    } else if (entry.startsWith("+++ ")) {
      const name = entry.slice(4);
      path = (name.startsWith('"') ? JSON.parse(name) : name).replace(/^b\//u, "");
    } else if (entry.startsWith("@@ ")) {
      line = Number(/^@@ -\d+(?:,\d+)? \+(\d+)/u.exec(entry)?.[1] ?? 0);
    } else if (entry.startsWith("+")) {
      if (path && productionFile(path) && !/^\+\s*\/\//u.test(entry)) {
        for (const [pattern, advice] of checks) {
          if (pattern.test(entry.slice(1))) findings.push({ path, line, advice });
        }
      }
      line++;
    } else if (entry.startsWith(" ")) {
      line++;
    }
  }
  return findings;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

export function review(base, head) {
  base ??= git(["merge-base", "HEAD", "origin/master"]).trim();
  const diff = git([
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--unified=0",
    "--end-of-options",
    base,
    ...(head ? [head] : []),
    "--",
    "native/**/*.rs",
    ":(exclude)native/quality/**",
  ]);
  const findings = reviewAddedLines(diff);
  if (!head) {
    for (const path of git([
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "native",
    ]).split("\0")) {
      if (!productionFile(path)) continue;
      const contents = readFileSync(path, "utf8");
      findings.push(
        ...reviewAddedLines(
          `diff --git a/${path} b/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n${contents
            .split("\n")
            .map((line) => "+" + line)
            .join("\n")}`,
        ),
      );
    }
  }
  return findings;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const findings = review(process.argv[2], process.argv[3]);
  for (const { path, line, advice } of findings) console.log(`${path}:${line} ${advice}`);
  if (!findings.length) console.log("No new Rust resource review signals.");
}
