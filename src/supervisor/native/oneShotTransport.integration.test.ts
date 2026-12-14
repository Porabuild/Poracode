import { describe, expect, it } from "vitest";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { runNativeCommandSync } from "@/shared/native/runNativeCommandSync";

const hostdAvailable = Boolean(tryResolveHostdBinary());

describe("native one-shot command transport end-to-end", () => {
  it.skipIf(!hostdAvailable)("captures stdout, stderr, and the real nonzero exit status", () => {
    const result = runNativeCommandSync(
      process.execPath,
      [
        "-e",
        "process.stdout.write('stdout-marker\\n'); process.stderr.write('stderr-marker\\n'); process.exitCode = 7;",
      ],
    );

    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({
      status: 7,
      stdout: "stdout-marker\n",
      stderr: "stderr-marker\n",
    });
  });

  it.skipIf(!hostdAvailable)("returns clean success after the child exits", () => {
    const result = runNativeCommandSync(process.execPath, ["-e", "process.stdout.write('ok');"]);

    expect(result.error).toBeUndefined();
    expect(result).toEqual({ status: 0, stdout: "ok", stderr: "" });
  });

  it.skipIf(!hostdAvailable)("enforces the native command deadline and reports timeout", () => {
    const result = runNativeCommandSync(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000);"],
      { timeout: 150 },
    );

    expect(result.status).toBeNull();
    expect(result.error).toMatchObject({ code: "ETIMEDOUT" });
  });
});
