import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { spawnExecdPty as spawnPty } from "../../pty/execdPtySpawn";
import { AcpTerminalManager } from "./terminalManager";

// Reproduce the host's exhausted PTY pool without consuming any real PTYs.
vi.mock("../../pty/execdPtySpawn", () => ({
  spawnExecdPty: vi.fn<typeof import("../../pty/execdPtySpawn").spawnExecdPty>(() => {
    throw new Error("posix_spawnp failed.");
  }),
}));

const managers: AcpTerminalManager[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.releaseAllAcpTerminals();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "acp-command-"));
  directories.push(cwd);
  const manager = new AcpTerminalManager({
    projectLocation: { kind: process.platform === "win32" ? "windows" : "posix", path: cwd },
    cwd,
    assertRequestSession: (id) => expect(id).toBe("session-1"),
  });
  managers.push(manager);
  const create = (script: string) =>
    manager.handleCreateTerminal({
      sessionId: "session-1",
      command: process.execPath,
      args: ["-e", script],
    });
  const request = (terminalId: string) => ({ sessionId: "session-1", terminalId });
  return { manager, create, request, cwd };
}

it.skipIf(process.platform === "win32")(
  "runs Bash scripts after login-shell setup with literal heredocs and intact exit codes",
  async () => {
    const { manager, request, cwd } = fixture();
    const loginShell = join(cwd, "login-shell");
    // Model a login shell that supplies environment but does not parse Bash
    // syntax. The command must reach the script interpreter as one argument.
    writeFileSync(
      loginShell,
      '#!/bin/sh\nexport ACP_LOGIN_VALUE="from login shell"\nwhile [ "$1" != "-c" ]; do shift; done\nexec /bin/sh "$@"\n',
      { mode: 0o700 },
    );
    const shell = process.env.SHELL;
    process.env.SHELL = loginShell;
    const literal = String.raw`$HOME $(touch unexpected) \`touch unexpected\` 'single' "double" C:\\Users\\demo slash\'quote`;
    try {
      const { terminalId } = await manager.handleCreateTerminal({
        sessionId: "session-1",
        command: `cat <<'EOF' > 'script with spaces.txt'
${literal}
EOF
values=(first 'two words')
printf '%s|%s|%s|%s' "\${values[1]}" "$ACP_LOGIN_VALUE" "$ACP_REQUEST_VALUE" "$PWD"
exit 7`,
        env: [{ name: "ACP_REQUEST_VALUE", value: "request 'value'" }],
      });
      await expect(manager.handleWaitForTerminalExit(request(terminalId))).resolves.toEqual({
        exitCode: 7,
      });
      expect(manager.handleTerminalOutput(request(terminalId)).output).toBe(
        `two words|from login shell|request 'value'|${realpathSync(cwd)}`,
      );
      expect(readFileSync(join(cwd, "script with spaces.txt"), "utf8")).toBe(`${literal}\n`);
      expect(readdirSync(cwd).sort()).toEqual(["login-shell", "script with spaces.txt"]);
    } finally {
      if (shell === undefined) delete process.env.SHELL;
      else process.env.SHELL = shell;
    }
  },
);

it("drains stdout and stderr with intact UTF-8 before returning the exit code", async () => {
  const { manager, create, request } = fixture();
  const { terminalId } = await create(`
    process.stdout.write(Buffer.from([0xe2]));
    setTimeout(() => {
      process.stdout.write(Buffer.from([0x82, 0xac]));
      process.stderr.write('stderr-' + 'x'.repeat(100000));
      process.exitCode = 3;
    }, 10);
  `);
  await expect(manager.handleWaitForTerminalExit(request(terminalId))).resolves.toEqual({
    exitCode: 3,
  });
  const result = manager.handleTerminalOutput(request(terminalId));
  expect(result.output).toContain("€");
  expect(result.output).toContain("stderr-" + "x".repeat(100000));
  expect(result.output).not.toContain("�");
  manager.handleReleaseTerminal(request(terminalId));
  expect(manager.getTerminalOutput(terminalId)).toBe(result.output);
  expect(spawnPty).not.toHaveBeenCalled();
});

it("runs and releases more commands than the concurrent limit without a PTY", async () => {
  const { manager, create, request } = fixture();
  // node -e pays a full runtime boot per iteration; /bin/sh -c keeps the same
  // real-process contract at a fraction of the spawn cost on POSIX.
  const runOk = () =>
    process.platform === "win32"
      ? create("process.stdout.write('ok')")
      : manager.handleCreateTerminal({
          sessionId: "session-1",
          command: "/bin/sh",
          args: ["-c", "printf ok"],
        });
  for (let index = 0; index < 35; index++) {
    const { terminalId } = await runOk();
    await expect(manager.handleWaitForTerminalExit(request(terminalId))).resolves.toEqual({
      exitCode: 0,
    });
    expect(manager.handleTerminalOutput(request(terminalId)).output).toBe("ok");
    manager.handleReleaseTerminal(request(terminalId));
  }
  expect(spawnPty).not.toHaveBeenCalled();
});

it("settles spawn errors with diagnostic output", async () => {
  const { manager, request } = fixture();
  const { terminalId } = await manager.handleCreateTerminal({
    sessionId: "session-1",
    command: "poracode-nonexistent-command-for-test",
    args: ["argument"],
  });
  await expect(manager.handleWaitForTerminalExit(request(terminalId))).resolves.toEqual({
    exitCode: 1,
  });
  expect(manager.handleTerminalOutput(request(terminalId)).output).toMatch(
    /ENOENT|No such file or directory/,
  );
  expect(spawnPty).not.toHaveBeenCalled();
});

function openDescendantFifo(cwd: string) {
  const path = join(cwd, "descendant-liveness");
  execFileSync("mkfifo", [path]);
  const buffer = Buffer.alloc(1);
  const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  return {
    path,
    isWriterClosed() {
      try {
        return readSync(reader, buffer) === 0;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EAGAIN") return false;
        throw error;
      }
    },
    close: () => closeSync(reader),
  };
}

it.skipIf(process.platform === "win32")("kills the command's owned process group", async () => {
  const { manager, request, cwd } = fixture();
  const fifo = openDescendantFifo(cwd);

  // Only the descendant opens the FIFO for writing. Its descriptor survives
  // exec, so EOF tracks its exit even if its PID has yet to be reaped.
  // Give the leader its own bounded sleep. A shell waiting on the descendant
  // can return its status (137) before the same group signal reaches the shell.
  const fallbackSeconds = 5;
  const startedAt = performance.now();
  try {
    const { terminalId } = await manager.handleCreateTerminal({
      sessionId: "session-1",
      command: "/bin/sh",
      args: [
        "-c",
        `/bin/sh -c 'exec 3>"$1"; printf ready; exec /bin/sleep "$2"' sh "$1" "$2" & exec /bin/sleep "$2"`,
        "sh",
        fifo.path,
        String(fallbackSeconds),
      ],
    });
    await vi.waitFor(() => {
      expect(manager.handleTerminalOutput(request(terminalId)).output).toBe("ready");
    });
    expect(fifo.isWriterClosed(), "descendant should hold the FIFO open before kill").toBe(false);

    manager.handleKillTerminal(request(terminalId));
    await expect(manager.handleWaitForTerminalExit(request(terminalId))).resolves.toEqual({
      signal: "SIGKILL",
    });
    // The manager can report the leader's exit while its inherited pipes are
    // still open. Observe the descendant's separate descriptor directly.
    await vi.waitFor(() => {
      expect(fifo.isWriterClosed(), "descendant should close the FIFO after group kill").toBe(true);
    });
    expect(performance.now() - startedAt).toBeLessThan(fallbackSeconds * 1_000);
    expect(spawnPty).not.toHaveBeenCalled();
  } finally {
    // Use the fixture's normal group cleanup on failure. Sleep also bounds the
    // descendant's lifetime if group termination itself regresses.
    try {
      manager.releaseAllAcpTerminals();
    } finally {
      fifo.close();
    }
  }
});

it("release settles pending waiters and retires the command", async () => {
  const { manager, create, request } = fixture();
  const { terminalId } = await create("setInterval(() => {}, 1000)");
  const waiting = manager.handleWaitForTerminalExit(request(terminalId));
  manager.handleReleaseTerminal(request(terminalId));
  await expect(waiting).resolves.toEqual({ signal: "SIGTERM" });
  expect(() => manager.handleTerminalOutput(request(terminalId))).toThrow("Invalid params");
  expect(spawnPty).not.toHaveBeenCalled();
});

it("cancels a terminal create awaiting cwd validation and admits the next create", async () => {
  const { manager, create, request } = fixture();
  const pending = create("process.stdout.write('cancelled')");
  manager.killAllAcpTerminals();
  await expect(pending).rejects.toMatchObject({ code: -32602 });
  const { terminalId } = await create("process.stdout.write('next turn')");
  await expect(manager.handleWaitForTerminalExit(request(terminalId))).resolves.toEqual({
    exitCode: 0,
  });
  expect(manager.handleTerminalOutput(request(terminalId)).output).toBe("next turn");
});

it("kills running host commands without requiring provider terminal/kill requests", async () => {
  const { manager, create, request } = fixture();
  const { terminalId } = await create(
    "process.stdout.write('running'); setInterval(() => {}, 1000)",
  );
  await vi.waitFor(() => {
    expect(manager.handleTerminalOutput(request(terminalId)).output).toBe("running");
  });
  manager.killAllAcpTerminals();
  const status = await manager.handleWaitForTerminalExit(request(terminalId));
  expect(status).not.toEqual({ exitCode: 0 });
  expect(manager.handleTerminalOutput(request(terminalId)).output).toBe("running");
});

it.skipIf(process.platform === "win32")(
  "reports leader exit while inherited pipes stay open and releases its descendants",
  async () => {
    const { manager, request, cwd } = fixture();
    const fifo = openDescendantFifo(cwd);

    const fallbackSeconds = 5;
    const startedAt = performance.now();
    let descendant = 0;
    const signalDescendant = (signal: 0 | "SIGKILL") => {
      try {
        process.kill(descendant, signal);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw error;
      }
    };
    const descendantIsGoneOrZombie = () => {
      if (!signalDescendant(0)) return true;
      if (process.platform !== "linux") return false;
      // Some container init processes leave orphaned children as zombies.
      try {
        const stat = readFileSync(`/proc/${descendant}/stat`, "utf8");
        return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return !signalDescendant(0);
        throw error;
      }
    };
    try {
      // Only the descendant opens the FIFO. Exec preserves that descriptor
      // and the inherited stdout and stderr until the same PID exits.
      const { terminalId } = await manager.handleCreateTerminal({
        sessionId: "session-1",
        command: "/bin/sh",
        args: [
          "-c",
          String.raw`/bin/sh -c 'exec 3>"$1"; printf "ready\n" >&2; exec /bin/sleep "$2"' sh "$1" "$2" &
printf 'pid:%s\n' "$!"
exit 0`,
          "sh",
          fifo.path,
          String(fallbackSeconds),
        ],
      });
      await vi.waitFor(() => {
        const { output, exitStatus } = manager.handleTerminalOutput(request(terminalId));
        descendant = Number(/^pid:(\d+)$/m.exec(output)?.[1] ?? 0);
        expect(descendant).toBeGreaterThan(0);
        expect(output).toMatch(/^ready$/m);
        expect(exitStatus).toEqual({ exitCode: 0 });
      });
      expect(signalDescendant(0)).toBe(true);
      expect(
        fifo.isWriterClosed(),
        "descendant should hold its descriptors after leader exit",
      ).toBe(false);
      await expect(manager.handleWaitForTerminalExit(request(terminalId))).resolves.toEqual({
        exitCode: 0,
      });

      manager.handleReleaseTerminal(request(terminalId));
      await vi.waitFor(() => {
        expect(fifo.isWriterClosed(), "release should close the descendant's descriptors").toBe(
          true,
        );
        expect(descendantIsGoneOrZombie(), "release should stop the descendant PID").toBe(true);
      });
      expect(performance.now() - startedAt).toBeLessThan(fallbackSeconds * 1_000);
      expect(spawnPty).not.toHaveBeenCalled();
    } finally {
      try {
        manager.releaseAllAcpTerminals();
      } finally {
        try {
          // A broken release can remove the record while leaving the child alive.
          if (descendant > 0 && !fifo.isWriterClosed()) signalDescendant("SIGKILL");
        } finally {
          fifo.close();
        }
      }
    }
  },
);

it("prunes released terminal command metadata when clearing released output", async () => {
  const { manager, create, request } = fixture();
  const command = "printf 'released-output\\n'";
  const { terminalId } = await create(command);
  await manager.handleWaitForTerminalExit(request(terminalId));
  await vi.waitFor(() => {
    expect(manager.getTerminalOutput(terminalId)).toContain("released-output");
  });

  manager.handleReleaseTerminal(request(terminalId));
  expect(manager.resolveAcpTerminalOutputByCommand(command)).toContain("released-output");

  manager.clearReleasedTerminalOutput();
  expect(manager.getTerminalOutput(terminalId)).toBeUndefined();
  expect(manager.resolveAcpTerminalOutputByCommand(command)).toBeUndefined();
});
