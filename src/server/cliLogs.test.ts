import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { TimerOptions } from "node:timers";
import { setTimeout as timerDelay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseServerCliCommand } from "./cliParse";
import { parseLogsCliOptions, readServerLogs, runServerLogs } from "./cliLogs";

vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setImmediate: actual.setImmediate,
    setTimeout: vi.fn<typeof actual.setTimeout>(actual.setTimeout),
  };
});

const timerDelayMock = vi.mocked(timerDelay);

type ControlledPoll = {
  entered: Promise<void>;
  release: () => void;
};

async function expectPollBeforeRecord(poll: ControlledPoll, next: Promise<unknown>): Promise<void> {
  const first = await Promise.race([
    poll.entered.then(() => "poll" as const),
    next.then(
      () => "record" as const,
      () => "record" as const,
    ),
  ]);
  expect(first).toBe("poll");
}

function installTwoControlledPolls(): [ControlledPoll, ControlledPoll] {
  const polls: ControlledPoll[] = [];
  for (let index = 0; index < 2; index++) {
    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    timerDelayMock.mockImplementationOnce(
      <T>(_delay?: number, value?: T, options?: TimerOptions) => {
        entered();
        return new Promise<T>((resolve, reject) => {
          const abort = () => {
            reject(options?.signal?.reason);
          };
          const finish = () => {
            options?.signal?.removeEventListener("abort", abort);
            resolve(value as T);
          };
          void released.then(finish);
          if (options?.signal?.aborted) abort();
          else options?.signal?.addEventListener("abort", abort, { once: true });
        });
      },
    );
    polls.push({ entered: enteredPromise, release });
  }
  return [polls[0]!, polls[1]!];
}

let root: string;
let path: string;
const controllers: AbortController[] = [];
beforeEach(() => {
  mkdirSync("tmp", { recursive: true });
  root = mkdtempSync(join(process.cwd(), "tmp/cli-logs-test-"));
  path = join(root, "server.log");
});
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.abort();
  rmSync(root, { force: true, recursive: true });
});
function reader(args: string[] = []) {
  const controller = new AbortController();
  controllers.push(controller);
  return {
    controller,
    records: readServerLogs(path, parseLogsCliOptions(args), controller.signal),
  };
}
async function collect<T>(records: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const record of records) result.push(record);
  return result;
}

it.each([
  { description: "zero line limit", args: ["--lines", "0"] },
  { description: "large line limit", args: ["--lines", "1001"] },
  { description: "fractional line limit", args: ["--lines", "1.5"] },
  { description: "missing line limit", args: ["--lines"] },
  { description: "repeated follow", args: ["--follow", "--follow"] },
  { description: "missing log path", args: ["--log-file"] },
  { description: "JSON option used as path", args: ["--log-file", "--json"] },
  { description: "unknown flag", args: ["--unknown"] },
  { description: "extra token", args: ["extra"] },
])("refuses invalid arguments $description before accessing files", ({ args }) => {
  expect(() => parseLogsCliOptions(args)).toThrow("logs");
});
it("dispatches logs and command-specific help without serve flags", () => {
  expect(parseServerCliCommand(["logs", "--follow", "--lines", "3", "--json"])).toBe("logs");
  expect(parseServerCliCommand(["logs", "--help"])).toBe("help");
  expect(() => parseServerCliCommand(["logs", "--host", "127.0.0.1"])).toThrow("logs");
});
it("prints only the selected tail and redacts existing diagnostic credential patterns", async () => {
  writeFileSync(path, "old\nAuthorization: Bearer secret-value\nporacode://pair#private\nlast");
  const { records } = reader(["--lines", "3"]);
  expect(await collect(records)).toEqual([
    { kind: "line", text: "Authorization: Bearer [redacted]" },
    { kind: "line", text: "poracode://[redacted]" },
    { kind: "line", text: "last" },
  ]);
});
it("omits the leading partial tail instead of printing a possible credential fragment", async () => {
  writeFileSync(path, "x".repeat(70000) + "\nsafe\n");
  const { records } = reader();
  const result = await collect(records);
  expect(result).toEqual([
    { kind: "notice", text: expect.stringContaining("64 KiB") },
    { kind: "line", text: "safe" },
  ]);
});
it("holds partial lines and UTF-8 sequences until the complete line can be redacted", async () => {
  writeFileSync(path, "ready\nBearer ");
  const { records, controller } = reader(["--follow"]);
  const [firstPoll, secondPoll] = installTwoControlledPolls();
  try {
    expect((await records.next()).value).toEqual({ kind: "line", text: "ready" });
    const next = records.next();
    await expectPollBeforeRecord(firstPoll, next);
    appendFileSync(path, Buffer.from([0xe2, 0x82]));
    firstPoll.release();
    await expectPollBeforeRecord(secondPoll, next);
    appendFileSync(path, Buffer.from([0xac, 0x0a]));
    secondPoll.release();
    expect((await next).value).toEqual({ kind: "line", text: "Bearer [redacted]" });
    controller.abort();
    expect((await records.next()).done).toBe(true);
  } finally {
    firstPoll.release();
    secondPoll.release();
    controller.abort();
    try {
      await records.return(undefined);
    } finally {
      timerDelayMock.mockReset();
    }
  }
});
it("follows replacement and truncation without retaining the old file handle", async () => {
  writeFileSync(path, "original long line\n");
  const { records, controller } = reader(["--follow"]);
  timerDelayMock.mockImplementationOnce(async () => undefined);
  timerDelayMock.mockImplementationOnce(async () => undefined);
  try {
    expect((await records.next()).value?.text).toBe("original long line");
    renameSync(path, path + ".1");
    writeFileSync(path, "replacement\n");
    expect((await records.next()).value?.kind).toBe("notice");
    expect((await records.next()).value?.text).toBe("replacement");
    writeFileSync(path, "new\n");
    expect((await records.next()).value?.kind).toBe("notice");
    expect((await records.next()).value?.text).toBe("new");
    controller.abort();
    await records.next();
  } finally {
    controller.abort();
    try {
      await records.return(undefined);
    } finally {
      timerDelayMock.mockReset();
    }
  }
});
it("bounds incomplete lines and discards their entire remainder before resuming", async () => {
  writeFileSync(path, "ready\n");
  const { records, controller } = reader(["--follow"]);
  timerDelayMock.mockImplementationOnce(async () => undefined);
  timerDelayMock.mockImplementationOnce(async () => undefined);
  try {
    await records.next();
    appendFileSync(path, "q".repeat(70000));
    expect((await records.next()).value).toEqual({
      kind: "notice",
      text: expect.stringContaining("overlong"),
    });
    appendFileSync(path, "hidden-end\nsafe\n");
    expect((await records.next()).value).toEqual({ kind: "line", text: "safe" });
    controller.abort();
    await records.next();
  } finally {
    controller.abort();
    try {
      await records.return(undefined);
    } finally {
      timerDelayMock.mockReset();
    }
  }
});
it("also omits an oversized line completed in the next bounded read", async () => {
  writeFileSync(path, "ready\n");
  const { records, controller } = reader(["--follow"]);
  const [firstPoll, secondPoll] = installTwoControlledPolls();
  try {
    await records.next();
    const next = records.next();
    await expectPollBeforeRecord(firstPoll, next);
    appendFileSync(path, "x".repeat(65530));
    firstPoll.release();
    await expectPollBeforeRecord(secondPoll, next);
    appendFileSync(path, "end-of-secret\nsafe\n");
    secondPoll.release();
    expect((await next).value?.kind).toBe("notice");
    expect((await records.next()).value?.text).toBe("safe");
    controller.abort();
    await records.next();
  } finally {
    firstPoll.release();
    secondPoll.release();
    controller.abort();
    try {
      await records.return(undefined);
    } finally {
      timerDelayMock.mockReset();
    }
  }
});
it("missing snapshots fail actionably; follow waits without creating any root", async () => {
  await expect(collect(reader().records)).rejects.toThrow("same --base-dir");
  const { records, controller } = reader(["--follow"]);
  timerDelayMock.mockImplementationOnce(async () => undefined);
  try {
    expect((await records.next()).value?.text).toContain("No server was started");
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, "created later\n");
    expect((await records.next()).value?.text).toBe("created later");
    controller.abort();
    await records.next();
  } finally {
    controller.abort();
    try {
      await records.return(undefined);
    } finally {
      timerDelayMock.mockReset();
    }
  }
});
it("refuses a directory and a symlink instead of following a different file", async () => {
  mkdirSync(path);
  await expect(collect(reader().records)).rejects.toThrow("regular file");
  rmSync(path, { recursive: true });
  // Directory junctions do not need Windows symlink privilege and are also refused.
  symlinkSync(root, path, "junction");
  await expect(collect(reader().records)).rejects.toThrow("regular file");
});

describe("active output and signal lifetime", () => {
  it("escapes terminal controls; structured output is versioned NDJSON", async () => {
    writeFileSync(path, "visible\u001b[31m\n");
    let text = "";
    const output = new Writable({
      write(chunk, _encoding, callback) {
        text += chunk;
        callback();
      },
    });
    await runServerLogs(root, parseLogsCliOptions(["--log-file", path]), output);
    expect(text).toBe("visible\\u001b[31m\n");
    text = "";
    await runServerLogs(root, parseLogsCliOptions(["--log-file", path, "--json"]), output);
    expect(JSON.parse(text)).toEqual({
      formatVersion: 1,
      view: "local-log",
      kind: "line",
      text: "visible\u001b[31m",
    });
  });
  it.each(["SIGINT", "SIGTERM"] as const)(
    "%s exits a waiting follower and restores listeners",
    async (signal) => {
      const before = process.listenerCount(signal);
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const output = new Writable({
        write(_chunk, _encoding, callback) {
          callback();
          started();
        },
      });
      const operation = runServerLogs(
        root,
        parseLogsCliOptions(["--log-file", path, "--follow"]),
        output,
      );
      await ready;
      process.emit(signal);
      await operation;
      expect(process.listenerCount(signal)).toBe(before);
      expect(output.listenerCount("error")).toBe(0);
    },
  );
  it("joins callback and asynchronous stream errors before removing active listeners", async () => {
    writeFileSync(path, "line\n");
    const error = new Error("controlled output failure");
    const before = process.listenerCount("SIGINT");
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback(error);
      },
    });
    await expect(
      runServerLogs(root, parseLogsCliOptions(["--log-file", path, "--follow"]), output),
    ).rejects.toBe(error);
    expect(output.listenerCount("error")).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(before);
    renameSync(path, path + ".retired");
  });
  it("an output error while following a missing file cancels the wait and is retained", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
        started();
      },
    });
    const operation = runServerLogs(
      root,
      parseLogsCliOptions(["--log-file", path, "--follow"]),
      output,
    );
    await ready;
    output.emit("error", new Error("fixture idle error"));
    await expect(operation).rejects.toThrow("fixture idle error");
    expect(output.listenerCount("error")).toBe(0);
  });
  it("keeps stream custody until an admitted write callback joins after interrupt", async () => {
    writeFileSync(path, "ready\n");
    let finish!: (error?: Error | null) => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        finish = callback;
        started();
      },
    });
    let settled = false;
    const operation = runServerLogs(
      root,
      parseLogsCliOptions(["--log-file", path, "--follow"]),
      output,
    ).finally(() => {
      settled = true;
    });
    await ready;
    process.emit("SIGINT");
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(output.listenerCount("error")).toBe(1);
    finish();
    await operation;
    expect(output.listenerCount("error")).toBe(0);
  });
});
