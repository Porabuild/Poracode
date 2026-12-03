import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import { awaitProcessTermination } from "./awaitProcessTermination";

/* oxlint-disable vitest/no-conditional-expect -- POSIX-only termination evidence; Windows has no equivalent SIGTERM/SIGKILL observation. */

const READY = "ready";
const SIGTERM_SEEN = "sigterm";
const posix = process.platform !== "win32";

/** Pull exact lines from the child while retaining everything already seen. */
function readLines(child: ChildProcess) {
  const lines = createInterface({ input: child.stdout! });
  const iterator = lines[Symbol.asyncIterator]();
  const seen: string[] = [];
  const take = async () => {
    const { value, done } = await iterator.next();
    if (done) return undefined;
    seen.push(value);
    return value;
  };
  return {
    seen,
    waitFor: async (marker: string) => {
      for (;;) {
        const line = await take();
        if (line === marker) return;
        if (line === undefined) throw new Error(`child stdout closed before "${marker}"`);
      }
    },
    drain: async () => {
      while ((await take()) !== undefined) {}
    },
    close: () => lines.close(),
  };
}

function spawnWorker(script: string): ChildProcess {
  return spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
}

describe("awaitProcessTermination", () => {
  it("waits for a SIGTERM-resistant worker to exit after escalation", async () => {
    const child = spawnWorker(
      [
        "const fs = require('node:fs');",
        `process.on('SIGTERM', () => fs.writeSync(1, '${SIGTERM_SEEN}\\n'));`,
        `fs.writeSync(1, '${READY}\\n');`,
        "setInterval(() => {}, 1000);",
      ].join(" "),
    );
    const closed = once(child, "close");
    const output = readLines(child);
    try {
      await output.waitFor(READY);
      await awaitProcessTermination(child, { graceMs: 100 });
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      await closed;
      await output.drain();
      if (posix) {
        expect(child.signalCode).toBe("SIGKILL");
        expect(output.seen).toContain(SIGTERM_SEEN);
      }
      await expect(awaitProcessTermination(child)).resolves.toBeUndefined();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
      output.close();
    }
  });

  it("does not wait a grace period when the process exits promptly", async () => {
    const child = spawnWorker(
      [
        "const fs = require('node:fs');",
        `process.on('SIGTERM', () => { fs.writeSync(1, '${SIGTERM_SEEN}\\n'); process.exit(0); });`,
        `fs.writeSync(1, '${READY}\\n');`,
        "setInterval(() => {}, 1000);",
      ].join(" "),
    );
    const closed = once(child, "close");
    const output = readLines(child);
    try {
      await output.waitFor(READY);
      await awaitProcessTermination(child);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      await closed;
      await output.drain();
      if (posix) {
        expect(child.exitCode).toBe(0);
        expect(output.seen).toContain(SIGTERM_SEEN);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
      output.close();
    }
  });

  it.runIf(posix)(
    "terminates lingering descendants after their owned group leader exits",
    async () => {
      const script =
        "const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); c.unref(); console.log(c.pid);";
      const child = spawn(process.execPath, ["-e", script], {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const closed = once(child, "close");
      try {
        const [data] = await once(child.stdout!, "data");
        expect(Number(String(data).trim())).toBeGreaterThan(0);
        await closed;
        await awaitProcessTermination(child, { ownedProcessGroup: true, graceMs: 500 });
        expect(() => process.kill(-child.pid!, 0)).toThrow(/ESRCH/);
      } finally {
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {}
        }
        await closed;
      }
    },
  );
});
