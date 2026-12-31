import { strict as assert } from "node:assert";
import { test } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { standalone, liveDriver, liveRequest } from "./host.mjs";

async function streamProbe(httpInput) {
  await standalone(async ({ env, dir, link }) => {
    const pty = join(dir, "Stream");
    execFileSync("git", ["init", "--quiet", pty], { cwd: dir, env });
    const lines = Array.from({ length: 2048 }, (_, index) =>
      createHash("sha256").update(String(index)).digest("hex"),
    );
    const data = lines.join("\n") + "\n";
    await writeFile(join(pty, "stream.txt"), data);
    const windows = process.platform === "win32";
    const app = liveDriver();
    const rounds = Number(process.env.BLOOD_PTY_ROUNDS ?? 4);
    const probe = spawn(app, [], { env, cwd: dir, timeout: 60000, killSignal: "SIGKILL" });
    let out = "",
      error = "";
    probe.stdout.on("data", (chunk) => {
      out += chunk;
    });
    probe.stderr.on("data", (chunk) => {
      error += chunk;
    });
    probe.stdin.end(
      liveRequest({
        link,
        pty,
        windows,
        httpInput,
        rounds,
        bytes: Buffer.byteLength(data),
        sha256: createHash("sha256").update(data).digest("hex"),
      }),
    );
    const [code] = await once(probe, "close");
    assert.equal(code, 0, error.slice(0, 200));
    assert.equal(Number(out.match(/bytes=(\d+)/u)?.[1]), 133120 * rounds);
    assert.match(out, /^PASS PTY bytes=\d+ messages=\d+ chunks=\d+ duration_ns=\d+\n$/u);
    process.stdout.write(out);
  });
}

await test("host-owned execd PTY delivers exact bytes through live input, resizing and cursor-sync v2", async () => {
  await streamProbe(false);
});

await test("terminal-write fallback serializes HTTP input while cursor-sync v2 streams the live PTY", async () => {
  await streamProbe(true);
});
