import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, realpath } from "node:fs/promises";
import { relative, isAbsolute } from "node:path";
import { test } from "node:test";
import { liveDriver, standalone } from "./host.mjs";

for (const [tls, size] of [
  [false, 8193],
  [true, 20 * 1024 * 1024 + 57],
]) {
  await test(
    "native attachment byte identity across " + (tls ? "pinned TLS chunks" : "loopback HTTP"),
    async () => {
      const contract = await readFile(new URL("../contracts/v3.schema", import.meta.url), "utf8");
      await standalone(
        async ({ link, env, dir }) => {
          const process = spawn(liveDriver(), [], { env, cwd: dir, timeout: 60000 });
          const result = once(process, "close");
          const stdout = [],
            stderr = [];
          process.stdout.on("data", (chunk) => stdout.push(chunk));
          process.stderr.on("data", (chunk) => stderr.push(chunk));
          process.stdin.end(JSON.stringify({ link, upload: size, contract }));
          const [exit] = await result;
          assert.equal(exit, 0, Buffer.concat(stderr).toString().slice(-300));
          const reply = JSON.parse(Buffer.concat(stdout));
          assert.equal(reply.calls, tls ? 6 : 1);
          assert.equal(reply.bytes, size);
          const file = await realpath(reply.path),
            path = relative(await realpath(dir), file);
          assert.ok(!isAbsolute(path) && !path.startsWith(".."));
          const data = await readFile(file);
          assert.equal(data.length, size);
          let mismatch = -1;
          for (let i = 0; i < size; i++)
            if (data[i] !== (i * 13 + 1) % 251) {
              mismatch = i;
              break;
            }
          assert.equal(mismatch, -1);
        },
        { tls, standaloneDefault: tls },
      );
    },
  );
}
