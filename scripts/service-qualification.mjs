#!/usr/bin/env node
/**
 * Runs the background service of an installed release with the real service
 * manager of this machine: systemd, launchd or the Task Scheduler. It installs,
 * restarts, stops, starts and removes it. For disposable machines only.
 *
 * Usage: node scripts/service-qualification.mjs --prefix <installed prefix> --disposable
 *        [--archive <file>]   needed for an administrator on Windows, who cannot have
 *        the service: a new ordinary user installs the archive and gets it instead
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseScratchRoot } from "./server-host-tools.mjs";
import { allocateLoopbackPort } from "./server-install-qualification.mjs";
import { activeProgram } from "./standalone-runtime.mjs";

const windows = process.platform === "win32";
// Both are set by main(), before anything runs a command.
let cli;
let env;

// The password lives in this process and in the credential store of the runner only.
export const ORDINARY_USER_SIGNIN_SCRIPT = String.raw`
  $ErrorActionPreference = 'Stop'
  $name = 'poracode-check'
  $address = '127.0.0.2'
  $target = "TERMSRV/$address"
  # Hex, so that the random part holds no '/', which is how the switches of cmdkey start.
  $password = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(16)) + 'aA1!'
  $started = Get-Date
  $client = $null
  try {
    New-LocalUser -Name $name -Password (ConvertTo-SecureString $password -AsPlainText -Force) | Out-Null
    Add-LocalGroupMember -Group 'Users' -Member $name
    Add-LocalGroupMember -Group 'Remote Desktop Users' -Member $name
    Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server' fDenyTSConnections 0
    Start-Service TermService
    # The service can run before it listens, and mstsc does not connect a second time.
    for ($left = 60; $left -gt 0; $left--) {
      if (Get-NetTCPConnection -LocalPort 3389 -State Listen -ErrorAction SilentlyContinue) { break }
      Start-Sleep 1
    }
    if ($left -eq 0) { throw 'Remote Desktop did not listen on port 3389.' }
    New-Item 'HKCU:\Software\Microsoft\Terminal Server Client' -Force | Out-Null
    Set-ItemProperty 'HKCU:\Software\Microsoft\Terminal Server Client' AuthenticationLevelOverride 0 -Type DWord
    cmdkey /generic:$target /user:$name /pass:$password
    if ($LASTEXITCODE) { throw 'cmdkey did not store the password.' }
    $client = Start-Process mstsc -ArgumentList "/v:$address" -PassThru
    for ($left = 90; $left -gt 0; $left--) {
      if ((query user $name 2>$null) -match 'Active') { break }
      Start-Sleep 1
    }
    query user
    if ($left -eq 0) { throw 'The ordinary user did not sign in.' }
    schtasks /create /f /tn $name /tr ('"' + $env:SHARED + '\run.cmd"') /sc once /st 00:00 /ru $name /it
    schtasks /run /tn $name
    for ($left = 600; $left -gt 0 -and -not (Test-Path "$env:SHARED\status.txt"); $left--) { Start-Sleep 1 }
  } catch {
    # What the sign-in was up against, read before the cleanup removes it.
    $failure = $_
    $ErrorActionPreference = 'Continue'
    "TermService: $((Get-Service TermService).Status)"
    "Listening on 3389: $([bool](Get-NetTCPConnection -LocalPort 3389 -State Listen -ErrorAction SilentlyContinue))"
    if ($client) { "mstsc exited: $($client.HasExited)" }
    "Password prompt open: $([bool](Get-Process CredentialUIBroker -ErrorAction SilentlyContinue))"
    cmdkey /list:$target
    Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4625; StartTime = $started } -ErrorAction SilentlyContinue |
      ForEach-Object { 'Refused sign-in: status 0x{0:X8}, sub-status 0x{1:X8}' -f $_.Properties[7].Value, $_.Properties[9].Value }
    throw $failure
  } finally {
    $ErrorActionPreference = 'Continue'
    # Only a session that was found: a bare logoff would end the session of the runner.
    foreach ($line in query user $name 2>$null) {
      if ($line -match '\s(\d+)\s+(Active|Disc)\s') { logoff $Matches[1] }
    }
    if ($client -and -not $client.HasExited) { Stop-Process -Id $client.Id -Force -ErrorAction SilentlyContinue }
    cmdkey /delete:$target | Out-Null
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { schtasks /delete /f /tn $name }
    if (Get-LocalUser $name -ErrorAction SilentlyContinue) { Remove-LocalUser $name }
  }
`;

function poracode(line, wanted = 0) {
  const started = Date.now();
  const result = spawnSync(cli, line, { env, encoding: "utf8", timeout: 120_000 });
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  process.stdout.write(
    `$ poracode ${line.join(" ")} (${Date.now() - started} ms, ${result.status})\n`,
  );
  assert.equal(result.status, wanted, `poracode ${line.join(" ")}: ${text}${result.error ?? ""}`);
  return text;
}

const owner = () => JSON.parse(poracode(["status", "--json"]));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

const administrator = () =>
  windows && spawnSync("net", ["session"], { stdio: "ignore" }).status === 0;

/**
 * Repeats this script as a new ordinary user. The task of the service runs on
 * the desktop of its user, so the user signs in over a loopback remote desktop.
 */
export function asOrdinaryUser(archive) {
  const shared = join(process.env.PUBLIC, `poracode-service-${process.pid}`);
  const file = (name) => join(shared, name);
  const scripts = dirname(fileURLToPath(import.meta.url));
  mkdirSync(shared);
  try {
    copyFileSync(archive, file(basename(archive)));
    writeFileSync(
      file("run.cmd"),
      [
        "@echo off",
        "set PREFIX=%LOCALAPPDATA%\\poracode-service-check",
        `set NODE="${process.execPath}"`,
        "(",
        `%NODE% "${join(scripts, "install-server-prefix.mjs")}" --tarball "${file(basename(archive))}" --prefix "%PREFIX%" && ^`,
        `%NODE% "${join(scripts, "service-qualification.mjs")}" --prefix "%PREFIX%" --disposable --ordinary`,
        `) > "${file("log.txt")}" 2>&1`,
        `echo %errorlevel% > "${file("status.txt")}"`,
        "",
      ].join("\r\n"),
    );
    const run = spawnSync("pwsh", ["-NoProfile", "-Command", ORDINARY_USER_SIGNIN_SCRIPT], {
      env: { ...process.env, SHARED: shared },
      encoding: "utf8",
    });
    process.stdout.write(`${run.stdout}${run.stderr}`);
    const read = (name) => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : "");
    process.stdout.write(read("log.txt"));
    assert.equal(read("status.txt").trim(), "0", "the service check of an ordinary user failed");
  } finally {
    rmSync(shared, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const prefixAt = args.indexOf("--prefix");
  assert(
    prefixAt >= 0 && args[prefixAt + 1] && args.includes("--disposable"),
    "Usage: service-qualification.mjs --prefix <installed prefix> --disposable",
  );
  const prefix = resolve(args[prefixAt + 1]);
  cli = activeProgram(prefix);
  const scratch = mkdtempSync(join(releaseScratchRoot(), "poracode-service-"));
  env = { ...process.env, PORACODE_BASE_DIR: join(scratch, "profile") };
  delete env.PORACODE_APP_VERSION;

  let failure;
  try {
    assert(!(args.includes("--ordinary") && administrator()), "this process is an administrator");
    assert.match(poracode(["service", "start"], 1), /No background service is installed/u);
    const port = await allocateLoopbackPort();
    const up = ["up", "--local-only", "--port", String(port), "--no-pair"];
    if (administrator()) {
      // The service belongs to an ordinary account, so it is refused here.
      assert.match(poracode(up, 1), /runs as administrator/u);
      assert.equal(owner().owner, "stopped");
      const archive = args[args.indexOf("--archive") + 1];
      assert(args.includes("--archive"), "--archive is required for an administrator on Windows");
      asOrdinaryUser(resolve(archive));
      // The ordinary user ran the checks; the finally below still removes the scratch.
      return;
    }
    poracode(up);
    const first = owner();
    assert.equal(first.owner, "live");
    assert.equal(
      JSON.parse(poracode(["service", "status", "--json"])).nativeRegistration,
      "installed",
    );
    assert((await fetch(`http://127.0.0.1:${port}/`)).status < 500);

    // It already runs, so nothing may replace it.
    poracode(["service", "install"]);
    poracode(["service", "start"]);
    assert.equal(owner().pid, first.pid);

    poracode(["service", "restart"]);
    const second = owner();
    assert.equal(second.owner, "live");
    assert.notEqual(second.pid, first.pid);

    assert.deepEqual(JSON.parse(poracode(["service", "stop", "--json"])), {
      service: "stop",
      state: "stopped",
    });
    // A manager that restarts what the user stopped would show up here.
    await pause(5_000);
    assert.equal(owner().owner, "stopped");
    poracode(["service", "stop"]);

    // The profile of a real server, with everything that it leaves behind.
    const backup = join(scratch, "backup");
    const receipt = JSON.parse(poracode(["backup", "--to", backup, "--json"]));
    assert(receipt.files > 0 && existsSync(join(backup, "state.sqlite")));
    poracode(["backup", "--to", backup], 1);

    poracode(["service", "start"]);
    assert.equal(owner().owner, "live");
    const { checks } = JSON.parse(poracode(["doctor", "--json"]));
    assert.equal(checks.find(({ name }) => name === "service")?.status, "ok");
    assert.match(JSON.parse(poracode(["pair", "--json"])).pairingUrl, /#.*token=/u);

    // A running service is not removed.
    poracode(["service", "uninstall"], 1);
    assert.equal(owner().owner, "live");
    poracode(["service", "stop"]);
    poracode(["service", "uninstall"]);
    assert.match(poracode(["service", "start"], 1), /No background service is installed/u);
  } catch (error) {
    failure = error;
  } finally {
    if (failure) {
      process.stderr.write(`${failure.stack}\n`);
      for (const line of [["doctor"], ["logs", "--lines", "60"]])
        process.stderr.write(
          spawnSync(cli, line, { env, encoding: "utf8", timeout: 60_000 }).stdout ?? "",
        );
      for (const line of [
        ["service", "stop"],
        ["service", "uninstall"],
      ])
        spawnSync(cli, line, { env, timeout: 60_000 });
    }
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  if (failure) process.exit(1);
  process.stdout.write(`The background service works on ${process.platform}-${process.arch}\n`);
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) await main();
