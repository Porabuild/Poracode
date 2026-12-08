import { describe, expect, it, vi } from "vitest";
import type { WslexecClient } from "./client";
import { createWslexecPty, wslExecLaunchFromCommand, type WslExecOpenRequest } from "./pty";
import type { WslexecExecutionEvent, WslexecResponse } from "./protocol";

function makeFakeClient() {
  const spawns: {
    distro: string;
    fields: Record<string, unknown>;
  }[] = [];
  const result = Promise.withResolvers<WslexecResponse>();
  type EventListener = (event: WslexecExecutionEvent) => void;
  let eventListener: EventListener | undefined;
  const client = {
    spawnExecution: vi.fn<
      (
        distro: string,
        fields: Record<string, unknown>,
        listener: EventListener,
      ) => Promise<WslexecResponse>
    >((distro, fields, listener) => {
      spawns.push({ distro, fields });
      eventListener = listener;
      return result.promise;
    }),
    input: vi.fn<(distro: string, executionId: string, data: Buffer) => boolean>(() => true),
    resize: vi.fn<(distro: string, executionId: string, cols: number, rows: number) => boolean>(
      () => true,
    ),
    close: vi.fn<(distro: string, executionId: string, mode: "polite" | "force") => boolean>(
      () => true,
    ),
    forgetExecution: vi.fn<(executionId: string) => void>(),
  };
  return {
    client: client as unknown as WslexecClient,
    raw: client,
    spawns,
    admit(pid = 4242, executionId = "generation-1") {
      result.resolve({ id: 1, ok: true, result: { executionId, pid } });
    },
    refuse(detail = "no staged binary", code = "EUNAVAIL") {
      result.resolve({ id: 1, ok: false, error: { code, detail } });
    },
    emit(event: WslexecExecutionEvent) {
      eventListener?.(event);
    },
  };
}

function openRequest(overrides: Partial<WslExecOpenRequest> = {}): WslExecOpenRequest {
  return {
    distro: "Ubuntu",
    command: "wsl.exe",
    args: [
      "-d",
      "Ubuntu",
      "--cd",
      "/home/u/proj",
      "--exec",
      "/bin/bash",
      "-l",
      "-i",
      "-c",
      "echo hi",
    ],
    options: { name: "xterm-color", cols: 100, rows: 30, cwd: "C:\\repo", env: {} },
    execution: {
      operationId: "operation-1",
      operationSeq: 1,
      executionGenerationId: "generation-1",
      leaseId: "lease-1",
      scopeKey: "thread-1",
    },
    linuxPath: "/home/u/proj",
    ...overrides,
  };
}

describe("wslExecLaunchFromCommand", () => {
  it("translates the agent launch line into a distro-local argv", () => {
    expect(
      wslExecLaunchFromCommand(
        "wsl.exe",
        [
          "-d",
          "Ubuntu",
          "--cd",
          "/home/u/proj",
          "--exec",
          "/bin/bash",
          "-l",
          "-i",
          "-c",
          "echo hi",
        ],
        "/fallback",
      ),
    ).toEqual({
      command: "/bin/bash",
      argv: ["-l", "-i", "-c", "echo hi"],
      cwd: "/home/u/proj",
      distro: "Ubuntu",
    });
  });

  it("falls back to the project path and accepts a bare command", () => {
    expect(wslExecLaunchFromCommand("wsl", ["-d", "Ubuntu", "bash"], "/home/u/proj")).toEqual({
      command: "bash",
      argv: [],
      cwd: "/home/u/proj",
      distro: "Ubuntu",
    });
  });

  it.each([
    ["user", "wsl.exe", ["-u", "root", "--exec", "bash"]],
    ["unknown option", "wsl.exe", ["--distribution", "Ubuntu", "--unknown"]],
    ["no command", "wsl.exe", ["-d", "Ubuntu"]],
    ["not a wsl command", "cmd.exe", ["--exec", "bash"]],
  ] as const)("refuses an unreproducible %s launch", (_label, command, args) => {
    expect(wslExecLaunchFromCommand(command, args, "/home/u/proj")).toBeUndefined();
  });
});

describe("WslexecPty", () => {
  it("refuses to open a launch aimed at a different distro", () => {
    const fake = makeFakeClient();
    expect(() =>
      createWslexecPty(fake.client, openRequest({ args: ["-d", "Debian", "--exec", "/bin/bash"] })),
    ).toThrow(/distro-local command/u);
    expect(fake.raw.spawnExecution).not.toHaveBeenCalled();
  });

  it("adopts the admitted pid and sends the translated spawn fields", async () => {
    const fake = makeFakeClient();
    const pty = createWslexecPty(fake.client, openRequest());
    await vi.waitFor(() => expect(fake.spawns).toHaveLength(1));
    expect(fake.spawns[0]).toEqual({
      distro: "Ubuntu",
      fields: {
        executionId: "generation-1",
        command: "/bin/bash",
        argv: ["-l", "-i", "-c", "echo hi"],
        cwd: "/home/u/proj",
        env: {},
        cols: 100,
        rows: 30,
      },
    });
    fake.admit();
    await pty.ready;
    expect(pty.pid).toBe(4242);
    expect(pty.cols).toBe(100);
    expect(pty.rows).toBe(30);
    expect(pty.process).toBe("bash");
    fake.emit({ type: "retired" });
    await pty.closed;
    expect(pty.exitConfirmed).toBe(true);
  });

  it("queues input until admission, then maps write and resize to requests", async () => {
    const fake = makeFakeClient();
    const pty = createWslexecPty(fake.client, openRequest());
    pty.write("early\r");
    expect(fake.raw.input).not.toHaveBeenCalled();
    fake.admit();
    await pty.ready;
    expect(fake.raw.input).toHaveBeenCalledExactlyOnceWith(
      "Ubuntu",
      "generation-1",
      Buffer.from("early\r"),
    );
    pty.write(Buffer.from("later"));
    expect(fake.raw.input).toHaveBeenLastCalledWith("Ubuntu", "generation-1", Buffer.from("later"));
    pty.resize(111, 33);
    expect(fake.raw.resize).toHaveBeenCalledExactlyOnceWith("Ubuntu", "generation-1", 111, 33);
    expect(pty.cols).toBe(111);
    fake.emit({ type: "retired" });
    await pty.closed;
  });

  it("decodes output and reports exit only after retirement proof", async () => {
    const fake = makeFakeClient();
    const pty = createWslexecPty(fake.client, openRequest());
    const data: string[] = [];
    const exits: { exitCode: number; signal?: number }[] = [];
    pty.onData((chunk) => data.push(chunk));
    pty.onExit((event) => exits.push(event));
    fake.admit();
    await pty.ready;
    fake.emit({ type: "output", data: Buffer.from("hello ") });
    fake.emit({ type: "output", data: Buffer.from("world") });
    expect(data.join("")).toBe("hello world");
    fake.emit({ type: "exited", exitCode: 42 });
    expect(exits).toHaveLength(0);
    fake.emit({ type: "retired" });
    await pty.closed;
    expect(exits).toEqual([{ exitCode: 42 }]);
    expect(pty.exitConfirmed).toBe(true);
  });

  it("maps a signal death to the shell exit-code convention", async () => {
    const fake = makeFakeClient();
    const pty = createWslexecPty(fake.client, openRequest());
    const exits: { exitCode: number; signal?: number }[] = [];
    pty.onExit((event) => exits.push(event));
    fake.admit();
    await pty.ready;
    fake.emit({ type: "exited", signal: "SIGTERM" });
    fake.emit({ type: "retired" });
    await pty.closed;
    expect(exits).toEqual([{ exitCode: 143, signal: 15 }]);
  });

  it("surfaces retirement-unresolved and exits without claiming proof", async () => {
    const fake = makeFakeClient();
    const pty = createWslexecPty(fake.client, openRequest());
    const data: string[] = [];
    const exits: { exitCode: number }[] = [];
    pty.onData((chunk) => data.push(chunk));
    pty.onExit((event) => exits.push(event));
    fake.admit();
    await pty.ready;
    fake.emit({ type: "exited", exitCode: 0 });
    fake.emit({ type: "retirement-unresolved", detail: "pid 77 survived SIGKILL" });
    await pty.closed;
    expect(data.join("")).toContain("[poracode]");
    expect(data.join("")).toContain("pid 77 survived SIGKILL");
    expect(exits).toEqual([{ exitCode: 1 }]);
    expect(pty.exitConfirmed).toBe(false);
    expect(fake.raw.forgetExecution).toHaveBeenCalledWith("generation-1");
  });

  it("surfaces daemon loss on the data and exit channels", async () => {
    const fake = makeFakeClient();
    const pty = createWslexecPty(fake.client, openRequest());
    const data: string[] = [];
    const exits: { exitCode: number }[] = [];
    pty.onData((chunk) => data.push(chunk));
    pty.onExit((event) => exits.push(event));
    fake.admit();
    await pty.ready;
    fake.emit({ type: "daemon-lost", error: new Error("wslexec daemon exited") });
    await pty.closed;
    expect(data.join("")).toContain("lost with its daemon");
    expect(exits).toEqual([{ exitCode: 1 }]);
    expect(pty.exitConfirmed).toBe(false);
  });

  it("kills through a forced close request", async () => {
    const fake = makeFakeClient();
    const pty = createWslexecPty(fake.client, openRequest());
    fake.admit();
    await pty.ready;
    pty.kill();
    expect(fake.raw.close).toHaveBeenCalledWith("Ubuntu", "generation-1", "force");
    fake.emit({ type: "exited", exitCode: 0 });
    fake.emit({ type: "retired" });
    await pty.closed;
    expect(pty.exitConfirmed).toBe(true);
  });

  it("surfaces a refused spawn honestly and confirms no admission", async () => {
    const fake = makeFakeClient();
    const pty = createWslexecPty(fake.client, openRequest());
    const data: string[] = [];
    const exits: { exitCode: number }[] = [];
    pty.onData((chunk) => data.push(chunk));
    pty.onExit((event) => exits.push(event));
    fake.refuse();
    await expect(pty.ready).rejects.toThrow(/not admitted/u);
    await pty.closed;
    expect(data.join("")).toContain("no staged binary");
    expect(exits).toEqual([{ exitCode: 1 }]);
    expect(pty.exitConfirmed).toBe(true);
  });
});
