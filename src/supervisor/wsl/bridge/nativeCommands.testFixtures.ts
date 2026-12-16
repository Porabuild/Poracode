import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const nativeRoot = resolve(__dirname, "../../../../native");
const binary =
  process.env.PORACODE_WSLEXEC_TEST_BIN ?? join(nativeRoot, "target/debug/poracode-wslexec");

/** Build the real helper when a local test run has not staged the CI binary. */
export function ensureWslexecTestBinary(): string {
  if (process.platform !== "linux") throw new Error("native wslexec requires Linux");
  if (!existsSync(binary)) {
    if (process.env.PORACODE_WSLEXEC_TEST_BIN)
      throw new Error(`wslexec test binary not found: ${binary}`);
    execFileSync("cargo", ["build", "--locked", "-p", "poracode-wslexec"], {
      cwd: nativeRoot,
      timeout: 120_000,
    });
  }
  if (!existsSync(binary)) throw new Error(`wslexec test binary not found: ${binary}`);
  return binary;
}

export interface NativeCommandReply {
  id: string;
  ok: boolean;
  data?: unknown;
  code?: string;
  message?: string;
}

/** Invoke the real Linux-only helper using the same NDJSON handshake as WSL. */
export async function nativeCommand(
  op: string,
  body: unknown,
  options: { env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<{ status: number; body: unknown }> {
  const helperBinary = ensureWslexecTestBinary();
  const id = "bridge-test-1";
  const wire = `${JSON.stringify({ id, op, body })}\n`;
  const reply = await new Promise<NativeCommandReply>((resolveReply, rejectReply) => {
    const child = spawn(helperBinary, ["--commands-v1"], {
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let helloSeen = false;
    let replied = false;
    let parsedReply: NativeCommandReply | undefined;
    let stderr = "";
    const timer = setTimeout(
      () => {
        child.kill("SIGKILL");
        rejectReply(new Error("wslexec commands helper timed out"));
      },
      Math.max(5_000, (options.timeoutMs ?? 10_000) + 5_000),
    );
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line: string) => {
      try {
        const value = JSON.parse(line) as Record<string, unknown>;
        if (!helloSeen) {
          helloSeen = true;
          if (
            value.helper !== "poracode-wslexec" ||
            value.mode !== "commands" ||
            value.protocolVersion !== 1
          ) {
            throw new Error("incompatible wslexec commands helper");
          }
          return;
        }
        if (value.id === id && !replied) {
          replied = true;
          if (typeof value.id !== "string" || typeof value.ok !== "boolean") {
            throw new Error("invalid wslexec commands reply");
          }
          parsedReply = {
            id: value.id,
            ok: value.ok,
            ...(value.data === undefined ? {} : { data: value.data }),
            ...(typeof value.code === "string" ? { code: value.code } : {}),
            ...(typeof value.message === "string" ? { message: value.message } : {}),
          };
          child.stdin!.end();
        }
      } catch (error) {
        clearTimeout(timer);
        child.kill("SIGKILL");
        rejectReply(error);
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectReply(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (parsedReply) resolveReply(parsedReply);
      else rejectReply(new Error(`wslexec closed before reply (${code}): ${stderr}`));
    });
    child.stdin.once("error", (error) => {
      clearTimeout(timer);
      child.kill();
      rejectReply(error);
    });
    // EOF cancels in-flight commands. Close only after the matching reply.
    child.stdin.write(wire);
  });
  if (reply.ok) return { status: 200, body: { ok: true, data: reply.data } };
  return {
    status: reply.code === "EBUSY" ? 429 : 400,
    body: { ok: false, code: reply.code, message: reply.message },
  };
}
