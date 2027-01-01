import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { asOrdinaryUser, ORDINARY_USER_SIGNIN_SCRIPT as setup } from "./service-qualification.mjs";

function inOrder(text, ...parts) {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    assert(at >= 0, `missing, or out of order: ${part}`);
    from = at + part.length;
  }
}

/** Every logoff of a script with its arguments, if it has any. Comments are not commands. */
const logoffCalls = (script) =>
  script
    .replace(/^\s*#.*$/gmu, "")
    .match(/\blogoff\b[^\r\n};]*/gu)
    ?.map((call) => call.trim());

void test("running the file starts the qualification", () => {
  // A guard that never matches would let CI pass without checking anything.
  const run = spawnSync(process.execPath, ["scripts/service-qualification.mjs"], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Usage: service-qualification\.mjs/u);
});

void test("mstsc starts only once Remote Desktop listens", () => {
  inOrder(
    setup,
    "Start-Service TermService",
    "Get-NetTCPConnection -LocalPort 3389 -State Listen",
    "throw 'Remote Desktop did not listen on port 3389.'",
    "Start-Process mstsc",
  );
});

void test("mstsc and its stored credential name the same address", () => {
  inOrder(setup, "$address = '127.0.0.2'", '"TERMSRV/$address"', '-ArgumentList "/v:$address"');
  assert.equal(setup.split("127.0.0.2").length, 2);
});

void test("cmdkey gets a password without '/' and its failure stops the sign-in", () => {
  assert.match(setup, /\$password = \[Convert\]::ToHexString\(/u);
  inOrder(setup, "/pass:$password\n", "if ($LASTEXITCODE) { throw", "Start-Process mstsc");
});

void test("a failed sign-in is described, then cleaned up without ending the runner session", () => {
  inOrder(
    setup,
    "try {",
    "New-LocalUser",
    "throw 'The ordinary user did not sign in.'",
    "} catch {",
    "throw $failure",
    "} finally {",
    "logoff $Matches[1]",
    "Stop-Process -Id $client.Id -Force -ErrorAction SilentlyContinue",
    "cmdkey /delete:$target",
    "schtasks /delete",
    "Remove-LocalUser",
  );
  // A logoff without a session number ends the session that runs the job.
  assert.deepEqual(logoffCalls(setup), ["logoff $Matches[1]"]);
  for (const bare of ["logoff", "logoff\n", "if ($x) { logoff }", "logoff; exit"])
    assert.deepEqual(logoffCalls(bare), ["logoff"], bare);
});

void test("the shared folder is removed when preparing the ordinary user fails", () => {
  const root = mkdtempSync(join(tmpdir(), "poracode-service-test-"));
  const previous = process.env.PUBLIC;
  process.env.PUBLIC = root;
  try {
    assert.throws(() => asOrdinaryUser(join(root, "missing.tar.gz")), { code: "ENOENT" });
    assert.deepEqual(readdirSync(root), []);
  } finally {
    if (previous === undefined) delete process.env.PUBLIC;
    else process.env.PUBLIC = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
