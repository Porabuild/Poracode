import { describe, it, expect, vi } from "vitest";
import { runNativeCommand, runNativeCommandBytes } from "@/shared/native/runNativeCommand";
import type { ProviderTransportProcess } from "@/shared/native/providerTransportClient";

const stopTransport = vi.hoisted(() =>
  vi.fn<typeof import("@/shared/native/stopProviderTransport").stopProviderTransport>(),
);
vi.mock("@/shared/native/stopProviderTransport", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/shared/native/stopProviderTransport")>();
  stopTransport.mockImplementation(original.stopProviderTransport);
  return { ...original, stopProviderTransport: stopTransport };
});

describe("native command capture", () => {
  it("keeps UTF-8 input and whitespace and passes only the supplied environment", async () => {
    const input = " 🎶".repeat(65000) + "\n";
    const { PATH, SystemRoot } = process.env;
    const result = await runNativeCommand(
      process.execPath,
      [
        "-e",
        'process.stdin.pipe(process.stdout);process.stderr.write(process.env.TEST_COMMAND_VALUE+":"+String(process.env.PORACODE_HOSTD_BIN))',
      ],
      { env: { PATH, SystemRoot, TEST_COMMAND_VALUE: "ok" }, input },
    );
    expect(result).toEqual({ stdout: input, stderr: "ok:undefined" });
  });
  it("distinguishes missing executables from a command that refused a request", async () => {
    await expect(
      runNativeCommand("poracode-absent-tool-for-test", [], { env: { PATH: "" } }),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("preserves arbitrary binary output", async () => {
    const expected = Buffer.from([0, 255, 137, 80, 78, 71, 13, 10, 26, 10]);
    const result = await runNativeCommandBytes(process.execPath, [
      "-e",
      `process.stdout.write(Buffer.from(${JSON.stringify([...expected])}))`,
    ]);
    expect(result.stdout).toEqual(expected);
    expect(result.stderr).toEqual(Buffer.alloc(0));
  });
  it("preserves failure status without including output or argv in diagnostics", async () => {
    const failure = runNativeCommand(process.execPath, [
      "-e",
      'process.stdout.write("secret");process.stderr.write("private");process.exitCode=7',
    ]);
    await expect(failure).rejects.toMatchObject({
      code: 7,
      stdout: "secret",
      stderr: "private",
      message: "Native command failed (7).",
    });
  });
  it("rejects when a stream exceeds its byte budget", async () => {
    await expect(
      runNativeCommand(process.execPath, ["-e", 'process.stderr.write("🎶")'], { maxBuffer: 3 }),
    ).rejects.toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
  });
  it("surfaces failed stop confirmation when a caller requires custody confirmation", async () => {
    stopTransport.mockImplementationOnce(async (child: ProviderTransportProcess) => {
      child.kill("SIGKILL");
      throw new Error("exit was not confirmed");
    });
    const controller = new AbortController();
    const request = runNativeCommand(process.execPath, ["-e", "process.stdin.resume()"], {
      signal: controller.signal,
      requireStopConfirmation: true,
    });
    controller.abort();
    await expect(request).rejects.toMatchObject({ code: "STOP_UNCONFIRMED" });
    expect(stopTransport).toHaveBeenCalledOnce();
  });

  it("drains fast-exiting command output across rapid runs without losing exit to stdin EPIPE", async () => {
    let runIndex = 0;
    for (let wave = 0; wave < 4; wave++) {
      const batch = Array.from({ length: 5 }, () => {
        const current = runIndex++;
        return runNativeCommand(
          process.execPath,
          ["-e", 'process.stdout.write("ok")'],
          current % 2 === 0 ? undefined : { input: "ignored-input\n" },
        );
      });
      const results = await Promise.all(batch);
      expect(results).toEqual(Array.from({ length: 5 }, () => ({ stdout: "ok", stderr: "" })));
    }
  }, 60_000);
});
