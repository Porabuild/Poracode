import { strict as assert } from "node:assert";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { standalone, repo } from "./host.mjs";

for (const tls of [false, true]) {
  test(
    "live native pairing, rotation, single-use tickets and replay over " +
      (tls ? "TLS 1.3 and WSS" : "loopback HTTP and WS"),
    async () => {
      await standalone(
        async ({ env, dir, link }) => {
          const probe = join(repo, "tmp/blood", process.platform === "win32" ? "live.exe" : "live");
          const child = spawn(probe, [], { env, cwd: dir, timeout: 60000, killSignal: "SIGKILL" });
          let out = "",
            error = "";
          child.stdout.on("data", (chunk) => {
            out += chunk;
          });
          child.stderr.on("data", (chunk) => {
            error += chunk;
          });
          child.stdin.end(link);
          const [code] = await once(child, "close");
          assert.equal(code, 0, error.slice(0, 100));
          assert.equal(out.trim(), "PASS transport tls=" + String(tls) + " sockets=2 pongs=8");
        },
        { tls },
      );
    },
  );
}

test("the desktop refuses a wrong self-signed leaf before consuming a real one-time grant", async () => {
  let original;
  await standalone(
    async ({ ready }) => {
      original = ready.tlsFingerprint;
    },
    { tls: true, certificate: "leaf-a" },
  );
  await standalone(
    async ({ env, dir, link, ready }) => {
      const app = join(
        repo,
        "dist/desktop-blood",
        process.platform === "win32" ? "Poracode.exe" : "Poracode",
      );
      const launch = async (input) => {
        const child = spawn(
          app,
          ["--scene", "remote", "--theme", "light", "--snap", join(dir, "remote.png")],
          { env, cwd: dir, timeout: 30000, killSignal: "SIGKILL" },
        );
        let result = "";
        child.stdout.on("data", (chunk) => {
          result += chunk;
        });
        child.stderr.resume();
        child.stdin.end(input);
        const [code] = await once(child, "close");
        return { code, connected: result.includes("Managed session connected") };
      };
      assert.deepEqual(await launch(link.replace(ready.tlsFingerprint, original)), {
        code: 1,
        connected: false,
      });
      assert.deepEqual(await launch(link), { code: 0, connected: true });
      assert.deepEqual(await launch(link), { code: 1, connected: false });
    },
    { tls: true, certificate: "leaf-b" },
  );
});
