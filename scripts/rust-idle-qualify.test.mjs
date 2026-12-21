import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkIdleBudget,
  parseLinuxCounters,
  parsePsCounters,
  parseWindowsCounters,
  sample,
} from "./rust-idle-qualify.mjs";

void test("idle qualification rejects missing, regressing and excessive counters", () => {
  const start = { cpu: 100, memory: 1024 * 1024, io: 32 };
  checkIdleBudget(start, { ...start, cpu: 350 }, 5_000);
  checkIdleBudget(start, { ...start, cpu: 3100 }, 300_000);
  for (const change of [
    { cpu: 99 },
    { cpu: 351 },
    { io: 31 },
    { io: 2_000_000 },
    { memory: 0 },
    { memory: 40 * 1024 * 1024 },
    { memory: null },
  ]) {
    assert.throws(() => checkIdleBudget(start, { ...start, ...change }, 5_000));
  }
  assert.throws(() => checkIdleBudget(start, { ...start, cpu: 3101 }, 300_000));
});

void test("Windows counters reject absent values and convert 100ns ticks", () => {
  assert.deepEqual(parseWindowsCounters("250000,4096,10,20"), { cpu: 25, memory: 4096, io: 30 });
  assert.throws(() => parseWindowsCounters("250000,,10,20"));
});

void test("macOS counters preserve block units and parse CPU time", () => {
  assert.deepEqual(parsePsCounters("1:02.50 8 3 4"), { cpu: 62500, memory: 8192, io: 7 });
  assert.throws(() => parsePsCounters("1:02.50 8 - 4"));
});

void test("Linux counters handle process names containing parentheses", () => {
  const stat = "12 (name ) with spaces) " + ["S", ...Array(10).fill("0"), "12", "8"].join(" ");
  const status = "VmRSS:\t 8 kB\n";
  const io = "read_bytes: 10\nwrite_bytes: 20\n";
  assert.deepEqual(parseLinuxCounters(stat, status, io, 100), { cpu: 200, memory: 8192, io: 30 });
  assert.throws(() => parseLinuxCounters(stat, "", io, 100));
  assert.throws(() => parseLinuxCounters(stat, status, io, 0));
});

void test("current process counters are available", () => {
  const counters = sample(process.pid);
  assert.ok(counters.cpu >= 0);
  assert.ok(counters.memory > 0);
  assert.ok(counters.io >= 0);
});
