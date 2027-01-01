import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The script runs on import, so the PowerShell of the sign-in is read from its source.
const source = readFileSync(new URL("./service-qualification.mjs", import.meta.url), "utf8");
const setup = /const setup = String\.raw`([^`]*)`/u.exec(source)?.[1] ?? "";

function inOrder(text, ...parts) {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    assert(at >= 0, `missing, or out of order: ${part}`);
    from = at + part.length;
  }
}

void test("mstsc starts only once Remote Desktop listens", () => {
  inOrder(
    setup,
    "Start-Service TermService",
    "Get-NetTCPConnection -LocalPort 3389 -State Listen",
    "throw 'Remote Desktop did not listen on port 3389.'",
    "Start-Process mstsc",
  );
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
    "Stop-Process -Id $client.Id",
    "cmdkey /delete:$target",
    "schtasks /delete",
    "Remove-LocalUser",
  );
  // A logoff without a session number ends the session that runs the job.
  const commands = setup.replace(/^\s*#.*$/gmu, "");
  assert.deepEqual(commands.match(/\blogoff [^\s}]+/gu), ["logoff $Matches[1]"]);
});
