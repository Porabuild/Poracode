import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { readPtyJobOwnerArtifact } from "@/shared/ptyJobOwnerArtifact";
import { ptyJobReplySchema } from "@/shared/contracts/ptyJobOwner";

// No application code runs until the kernel job has accepted this process.
const bootstrap = `process.once("message", () => {
  const entry = process.argv[1];
  process.once("disconnect", () => process.emit("SIGTERM"));
  process.channel.unref();
  if (process.argv[2]) {
    const child = require("node:child_process").spawn(entry, JSON.parse(process.argv[2]), { stdio: "inherit", windowsHide: true });
    child.once("error", () => process.exit(1));
    child.once("exit", (code) => process.exit(code ?? 1));
    return;
  }
  process.argv = [process.execPath, entry, ...JSON.parse(process.argv[3] || "[]")];
  // Node -e exposes synthetic paths globally. ESM helpers must resolve from their own file.
  delete globalThis.__dirname;
  delete globalThis.__filename;
  require("node:module").runMain(entry);
});
process.send("waiting");`;

export async function launchWindowsHost(
  entrypoint: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  nativeArgs?: readonly string[],
  execArgv: readonly string[] = [],
  nodeArgs: readonly string[] = [],
): Promise<{ child: ChildProcessWithoutNullStreams; retire: () => Promise<void> }> {
  if (process.arch !== "x64" && process.arch !== "arm64")
    throw new Error("Unsupported Windows architecture");
  const artifact = readPtyJobOwnerArtifact(
    join(cwd, "resources/pty-job-owner"),
    process.arch === "x64" ? "win32-x64" : "win32-arm64",
  );
  const nonce = randomBytes(24).toString("hex");
  const helper = spawn(artifact.path, ["--pty-job-v1", nonce, String(process.pid)], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: helper.stdout });
  const replies = lines[Symbol.asyncIterator]();
  helper.stderr.resume();
  // A broken control pipe invalidates the reply stream, including during teardown.
  helper.stdin.on("error", () => lines.close());
  const exited = new Promise<number | null>((resolve, reject) => {
    helper.once("error", reject);
    helper.once("exit", resolve);
  });
  // A failed helper must not produce an unhandled rejection before retirement.
  void exited.catch(() => {});
  async function reply(kind: string, suffix: string[] = []) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        replies.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Windows job owner timed out")), 10000);
        }),
      ]);
      if (result.done) throw new Error("Windows job owner closed");
      const parsed = ptyJobReplySchema.safeParse(result.value.split(" "));
      if (
        !parsed.success ||
        parsed.data[0] !== kind ||
        parsed.data[1] !== nonce ||
        suffix.some((part, index) => parsed.data[index + 2] !== part)
      ) {
        throw new Error("Windows job owner refused assignment or retirement");
      }
      return parsed.data;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  const send = (command: string) => helper.stdin.write(`${command} ${nonce}\n`);
  let child: ChildProcessWithoutNullStreams | undefined;
  let retirement: Promise<void> | undefined;
  const retire = () =>
    (retirement ??= (async () => {
      try {
        if (!helper.stdin.destroyed) send("close-v1");
        await reply("retired-v1", ["0"]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const code = await Promise.race([
            exited,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("Windows job owner did not exit")), 10000);
            }),
          ]);
          if (code !== 0) throw new Error("Windows job owner did not retire cleanly");
        } finally {
          clearTimeout(timer);
        }
      } finally {
        helper.stdin.end();
        lines.close();
      }
    })());
  try {
    await reply("ready-v1");
    send("bind-v1");
    await reply("bound-v1");
    child = spawn(
      process.execPath,
      [
        ...execArgv,
        "-e",
        bootstrap,
        entrypoint,
        nativeArgs ? JSON.stringify(nativeArgs) : "",
        JSON.stringify(nodeArgs),
      ],
      {
        cwd,
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      },
    ) as ChildProcessWithoutNullStreams;
    const waiting = child;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Host gate timed out")), 10000);
      waiting.once("message", (message) => {
        clearTimeout(timer);
        if (message === "waiting") resolve();
        else reject(new Error("Invalid host gate"));
      });
      waiting.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      waiting.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("Host exited before assignment"));
      });
    });
    if (!child.pid) throw new Error("Missing host PID");
    helper.stdin.write(`prepare-v1 ${nonce} 1 ${child.pid}\n`);
    await reply("prepared-v1", ["1", String(child.pid)]);
    if (!child.connected || child.exitCode !== null || child.signalCode !== null)
      throw new Error("Host exited before assignment");
    helper.stdin.write(`assign-v1 ${nonce} 1\n`);
    await reply("assigned-v1", ["1", String(child.pid)]);
    child.send("admit");
    return { child, retire };
  } catch (error) {
    // Closing the control pipe retires any process already assigned to the job.
    helper.stdin.end();
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    throw error;
  }
}
