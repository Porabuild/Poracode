import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, it, expect } from "vitest";
import { ExecdBridgePty, resolveExecdBinaryPath } from "@/supervisor/pty/execdPtySpawn";
import { managedPtyCustody } from "@/supervisor/pty/managedPty";
import { environment, report, stats } from "./benchUtil";

// An interactive POSIX shell ignores TERM. The second case also ignores
// hangup, so Rust must finish retiring the owned process group.
describe.runIf(process.platform !== "win32")("POSIX terminal retirement", () => {
  it.each(["TERM", "TERM HUP"])(
    "confirms native PTY shutdown for a shell ignoring %s",
    async (signals) => {
      const binary = resolveExecdBinaryPath({ resourcesDirectory: resolve("resources") });
      if (!binary)
        throw new Error("Run bun run prepare:execd before the terminal performance suite.");
      const measurements: number[] = [];
      for (let i = 0; i < 5; i++) {
        const pty = new ExecdBridgePty(
          "/bin/sh",
          ["-c", "trap '' " + signals + "; printf ready; read val"],
          binary,
          { cwd: "/", env: {} },
        );
        const owner = managedPtyCustody(pty)!;
        const ready = Promise.withResolvers<void>();
        let output = "";
        pty.onData((chunk) => {
          output += chunk;
          if (output.includes("ready")) ready.resolve();
        });
        const timer = new AbortController();
        try {
          const deadline = sleep(2000, false, { signal: timer.signal });
          expect(
            await Promise.race([
              ready.promise.then(() => true),
              owner.closed.then(() => false),
              deadline,
            ]),
          ).toBe(true);
          timer.abort();
          const start = performance.now();
          const shutdownTimer = new AbortController();
          try {
            const confirmed = await Promise.race([
              owner.close().then(() => owner.exitConfirmed),
              sleep(2000, false, { signal: shutdownTimer.signal }),
            ]);
            measurements.push(performance.now() - start);
            expect(confirmed).toBe(true);
          } finally {
            shutdownTimer.abort();
          }
        } finally {
          timer.abort();
          if (!owner.exitConfirmed) pty.kill("SIGKILL");
        }
      }
      const elapsed = stats(measurements);
      report("terminal retirement", { ...environment(), signals, ms: elapsed });
      expect(elapsed.max).toBeLessThan(2000);
    },
  );
});
