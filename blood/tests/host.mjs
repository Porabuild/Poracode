import { strict as assert } from "node:assert";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const repo = fileURLToPath(new URL("../../", import.meta.url));
const helpers = join(repo, "dist/desktop-blood/libexec");
const binary = join(
  helpers,
  process.platform === "win32" ? "poracode-hostd.exe" : "poracode-hostd",
);

export function isolated(dir) {
  const env = {
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    TMPDIR: dir,
    TEMP: dir,
    TMP: dir,
    SHELL: "/bin/bash",
    LANG: "en_US.UTF-8",
    PORACODE_BASE_DIR: join(dir, "host"),
    PORACODE_MOCK_AGENTS: "1",
    PORACODE_DISABLE_USAGE_COLLECTION: "1",
    PORACODE_TELEMETRY_ENABLED: "0",
    DO_NOT_TRACK: "1",
    PORACODE_CREDSTORE_TEST_VAULT_DIR: join(dir, "vault"),
  };
  for (const key of [
    "PATH",
    "SystemRoot",
    "WINDIR",
    "PATHEXT",
    "COMSPEC",
    "DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "WAYLAND_DISPLAY",
    "LD_LIBRARY_PATH",
    "VK_ICD_FILENAMES",
    "VK_DRIVER_FILES",
    "LP_NUM_THREADS",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

// Every native probe installs the same schema the packaged desktop uses.
// Transport fixtures must never use the public-only bare reducer.
export function liveRequest(fields) {
  const contract = readFileSync(join(repo, "dist/desktop-blood/contract.json"), "utf8");
  assert.ok(
    contract === readFileSync(join(repo, "blood/contracts/v3.schema"), "utf8"),
    "rebuild the desktop with the current v3 contract",
  );
  return JSON.stringify({ ...fields, contract });
}

export function liveDriver() {
  const executable = join(repo, "tmp/blood", process.platform === "win32" ? "live.exe" : "live");
  accessSync(executable, constants.X_OK);
  return executable;
}

export async function standalone(exercise, options = {}) {
  accessSync(binary, constants.X_OK);
  accessSync(join(repo, "dist/web-blood/index.html"), constants.R_OK);
  const tmp = join(repo, "tmp/blood");
  await mkdir(tmp, { recursive: true });
  const dir = await mkdtemp(join(tmp, "host-"));
  const env = isolated(dir);
  const root = env.PORACODE_BASE_DIR + ".host-v1";
  let child;
  let closed;
  try {
    if (options.seedAgent) {
      env.PORACODE_IS_DEV = "1";
      env.PORACODE_DEV_AGENT_STATUS_SEED = join(dir, "agents.json");
      const fixture = JSON.parse(
        await readFile(join(repo, "protocol/remote/v3/fixtures/thread-history.json"), "utf8"),
      );
      await writeFile(
        env.PORACODE_DEV_AGENT_STATUS_SEED,
        JSON.stringify({
          version: 99,
          wsl: [],
          windows: [
            {
              kind: fixture.thread.agentKind,
              installed: true,
              version: "1.0.0",
            },
          ],
        }),
      );
    }
    if (
      options.seedTools ||
      options.seedWorkflow ||
      options.seedCatalog ||
      options.seedReview ||
      options.seedArchive
    ) {
      execFileSync(
        "python3",
        [
          "-c",
          [
            "from blood.scripts.visual_fixture import seed, seed_catalog",
            "from pathlib import Path",
            "import os,sys",
            "fixture=Path(sys.argv[1])/'sample'",
            "seed(fixture,os.environ," +
              (options.seedTools ? "True" : "False") +
              "," +
              (options.seedWorkflow ? "True" : "False") +
              ",archived=" +
              (options.seedArchive ? "True" : "False") +
              ")",
            ...(options.seedCatalog ? ["seed_catalog(fixture)"] : []),
            ...(options.seedContext
              ? ["from blood.scripts.visual_fixture import seed_context", "seed_context(fixture)"]
              : []),
            "(fixture/'data').rename(sys.argv[2])",
          ].join("\n"),
          dir,
          root,
        ],
        { cwd: repo, env },
      );
    }
    if (options.seedUsage) {
      // Only a mock supervisor can read this disposable cache. It never
      // starts automatic collectors or performs a live refresh.
      assert.equal(env.PORACODE_MOCK_AGENTS, "1");
      env.PORACODE_DISABLE_USAGE_COLLECTION = "0";
      execFileSync(
        "python3",
        [
          "-c",
          "from blood.scripts.visual_fixture import seed_usage_cache; from pathlib import Path; import sys; seed_usage_cache(Path(sys.argv[1]))",
          root,
        ],
        { cwd: repo, env },
      );
    }
    if (options.seedReview) {
      const fixture = execFileSync(
        "python3",
        [
          "-c",
          [
            "from blood.scripts.visual_fixture import seed_review",
            "from pathlib import Path",
            "import os,sys,json",
            "home=Path(sys.argv[1])",
            "print(json.dumps(seed_review(home,home/'sample/project',os.environ)))",
          ].join("\n"),
          dir,
        ],
        { cwd: repo, env, encoding: "utf8" },
      );
      Object.assign(env, JSON.parse(fixture));
    }
    const args = [
      "--serve",
      "--root",
      root,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--profile-namespace",
      env.PORACODE_BASE_DIR,
      "--host-mode",
      options.standaloneDefault ? "helper" : "cli",
      "--host-control",
      "--mint-pairing-token",
      "--exit-on-stdin-eof",
      "--web-root",
      join(repo, "dist/web-blood"),
    ];
    if (options.sessionTtlMs !== undefined) {
      assert.ok(Number.isSafeInteger(options.sessionTtlMs) && options.sessionTtlMs > 0);
      args.push("--session-ttl-ms", String(options.sessionTtlMs));
    }
    if (options.tls) {
      const cert = join(dir, "cert.pem");
      const key = join(dir, "key.pem");
      if (options.certificate) {
        assert.ok(["leaf-a", "leaf-b"].includes(options.certificate));
        const fixture = join(
          repo,
          "protocol/remote/v3/fixtures/tls-pin",
          options.certificate + ".p12",
        );
        const extract = ["pkcs12", "-legacy", "-in", fixture, "-passin", "pass:poracode-test"];
        execFileSync("openssl", [...extract, "-nokeys", "-out", cert], {
          env,
          cwd: dir,
          stdio: "ignore",
        });
        execFileSync("openssl", [...extract, "-nocerts", "-nodes", "-out", key], {
          env,
          cwd: dir,
          stdio: "ignore",
        });
      } else
        execFileSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=IP:127.0.0.1,DNS:localhost",
            "-out",
            cert,
            "-keyout",
            key,
          ],
          { cwd: dir, env, stdio: "ignore" },
        );
      args.push("--tls-cert", cert, "--tls-key", key);
    }
    child = spawn(binary, args, { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
    closed = once(child, "close");
    const output = createInterface({ input: child.stdout });
    child.stderr.resume();
    const line = once(output, "line", { signal: AbortSignal.timeout(20000) });
    const first = await Promise.race([line, closed]);
    assert.ok(typeof first[0] === "string", "standalone host exited before readiness");
    const ready = JSON.parse(first[0]);
    assert.equal(ready.type, "ready");
    assert.equal(ready.host, "127.0.0.1");
    assert.ok(ready.pairingToken);
    const url = (options.tls ? "https" : "http") + "://127.0.0.1:" + ready.port;
    const link = (token, pin = ready.tlsFingerprint) =>
      url +
      "/#token=" +
      encodeURIComponent(token) +
      (pin ? "&fp=" + encodeURIComponent("sha256:" + pin) : "");
    const pair = (scope = "operator") => {
      const raw = execFileSync(binary, ["--ssh-pair", "--root", root, "--scope", scope], {
        env,
        cwd: dir,
        timeout: 10000,
      });
      const address = new URL(JSON.parse(raw.toString()).pairingUrl);
      const token = new URLSearchParams(address.hash.slice(1)).get("token");
      assert.ok(token);
      return link(token);
    };
    await exercise({ url, link: link(ready.pairingToken), pair, dir, env, root, ready });
  } finally {
    if (child) {
      child.stdin.end();
      const terminate = setTimeout(() => child.kill("SIGKILL"), 15000);
      try {
        const [code] = await closed;
        assert.equal(code, 0, "host must release all leases and exit cleanly");
      } finally {
        clearTimeout(terminate);
        await rm(dir, { recursive: true, force: true });
      }
    } else await rm(dir, { recursive: true, force: true });
  }
}
