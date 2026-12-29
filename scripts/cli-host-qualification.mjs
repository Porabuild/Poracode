#!/usr/bin/env node
/**
 * Runs the administration and task commands of an installed `poracode` against
 * the real host of the same release, with a scripted agent and no network. The
 * recorded comparisons of the CLI use a stand-in host; this is where a field
 * the real host drops or renames shows.
 *
 * Usage: node scripts/cli-host-qualification.mjs --prefix <installed prefix>
 *        node scripts/cli-host-qualification.mjs --program <poracode>
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseScratchRoot } from "./server-host-tools.mjs";
import { standaloneCliRelativePath } from "./standalone-runtime.mjs";

const SECRET = "qualification-secret-value";
const windows = process.platform === "win32";
const agent = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../tests/native-e2e/fixtures/structured-load-agent.mjs",
);

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const prefix = option("--prefix");
const target = `${process.platform}-${process.arch}`;
const program =
  option("--program") ??
  (prefix && join(prefix, "current", ...standaloneCliRelativePath(target).split("/")));
assert(program, "Usage: cli-host-qualification.mjs --prefix <prefix> | --program <poracode>");
const cli = resolve(program);

const scratch = realpathSync.native(mkdtempSync(join(releaseScratchRoot(), "poracode-cli-host-")));
const home = join(scratch, "home");
const project = join(scratch, "project");
for (const folder of [home, project]) mkdirSync(folder);
const env = {
  ...process.env,
  PORACODE_BASE_DIR: join(scratch, "profile"),
  PORACODE_SECRET_STORAGE_KEY: Buffer.alloc(32, 7).toString("base64"),
  PORACODE_REMOTE_ACCESS_HOST: "127.0.0.1",
  PORACODE_REMOTE_ACCESS_PORT: "0",
};
// Provider probes must not read the logins or settings of this machine.
for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME"])
  env[name] = home;
for (const name of ["PORACODE_APP_VERSION", "PORACODE_MOCK_AGENTS", "GH_TOKEN", "GITHUB_TOKEN"])
  delete env[name];

let commands = 0;
function poracode(line, { status = 0, input, cwd = scratch } = {}) {
  commands += 1;
  const attempt = () =>
    spawnSync(cli, line, { env, cwd, input: input ?? "", encoding: "utf8", timeout: 120_000 });
  let run = attempt();
  if (run.stderr?.includes("64 changes a minute")) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 61_000);
    run = attempt();
  }
  const text = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  const shown = `poracode ${line.join(" ")}`;
  assert.equal(run.status, status, `${shown}: ${text}${run.error ?? ""}`);
  assert(!text.includes(SECRET), `${shown} printed a secret`);
  return { out: run.stdout, text };
}
const ask = (...line) => JSON.parse(poracode([...line, "--json"]).out);
const refuse = (line, words, input) =>
  assert.match(poracode(line, { status: 1, ...(input ? { input } : {}) }).text, words);
const file = (name, value) => {
  const path = join(scratch, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  return path;
};
const step = (name) => process.stdout.write(`- ${name}\n`);

function agentEnvironment(extra = {}) {
  return { STRUCTURED_LOAD_RATE_PER_SEC: "0", STRUCTURED_LOAD_MODELS: "alpha,beta", ...extra };
}
function addAgent(id, extra) {
  const definition = file(`${id}.json`, {
    binary: process.execPath,
    args: [agent],
    cwd: "project",
    authMode: "none",
  });
  const added = ask(
    ...["providers", "custom", "add", id, "--name", "Scripted agent"],
    ...["--config-file", definition, "--env-file", file(`${id}-env.json`, agentEnvironment(extra))],
  );
  return added.agent.kind;
}

function projects() {
  step("projects");
  const added = ask("projects", "add", project);
  assert.equal(added.created, true);
  assert.equal(added.project.location.path, project);
  const again = ask("projects", "add", ".", "--name", "Renamed");
  assert.equal(typeof again.project.id, "string");
  assert.equal(ask("projects", "add", project).created, false);
  assert.equal(ask("projects", "inspect", added.project.id).project.id, added.project.id);
  assert(ask("projects", "list").projects.some((entry) => entry.id === added.project.id));
  poracode(["projects", "list"]);
}

function providers() {
  step("providers and accounts");
  const kind = addAgent("scripted", { FIXTURE_SECRET: SECRET });
  assert(ask("providers", "custom", "list").agents.some((entry) => entry.kind === kind));
  ask("providers", "custom", "configure", "scripted", "--name", "Renamed agent");
  assert.equal(
    ask("providers", "custom", "inspect", "scripted").agent.displayName,
    "Renamed agent",
  );
  assert(ask("providers", "drivers").drivers.length > 0);
  ask("providers", "list");
  ask("providers", "list", "--refresh");

  const profile = ["providers", "add", "work", "--driver", "claude", "--name", "Work"];
  ask(
    ...profile,
    ...["--config-file", file("profile.json", { configDir: join(scratch, "claude") })],
    ...["--env-file", file("profile-env.json", { ANTHROPIC_API_KEY: SECRET })],
  );
  ask("providers", "configure", "work", "--name", "Work account", "--disable");
  ask("providers", "unset-env", "work", "ANTHROPIC_API_KEY");
  poracode(["providers", "list"]);
  ask("providers", "remove", "work", "--yes");
  ask("auth", "methods", kind);
  refuse(["auth", "accounts", kind], /does not support credential management/u);
  return kind;
}

async function pairings(address) {
  step("pairings and clients");
  const grant = ask("pairings", "create", "--label", "qualification", "--ttl", "1m");
  const link = new URL(grant.localPairingUrl);
  const credential = new URLSearchParams(
    link.hash.slice(link.hash.indexOf("?") + 1).replace(/^#/u, ""),
  ).get("token");
  const answer = await fetch(new URL("/oauth/token", address), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grantType: "pairing-token", credential }),
  });
  assert.equal(answer.status, 200);
  const { sessionId } = await answer.json();
  assert.deepEqual(
    ask("clients", "list").clients.map((client) => client.id),
    [sessionId],
  );
  ask("clients", "revoke", sessionId);
  assert.deepEqual(ask("clients", "list").clients, []);
  const unused = ask("pairings", "create", "--preset", "viewer");
  assert(ask("pairings", "list").pairings.some((entry) => entry.id === unused.id));
  ask("pairings", "revoke", unused.id);
}

function mcp() {
  step("MCP servers");
  const url = "https://mcp.invalid/mcp";
  const server = (headers) => ({
    id: "tools",
    name: "tools",
    transport: { type: "http", url, headers },
  });
  ask("mcp", "add", "tools", "--config-file", file("mcp.json", server({ "x-key": SECRET })));
  ask("mcp", "inspect", "tools");
  ask("mcp", "configure", "tools", "--config-file", file("mcp-new.json", server({})), "--yes");
  ask("mcp", "disable", "tools");
  ask("mcp", "enable", "tools");
  ask("mcp", "auth", "status", "tools");
  ask("mcp", "auth", "logout", "tools", "--yes");
  poracode(["mcp", "list"]);
  ask("mcp", "remove", "tools", "--yes");
  assert.deepEqual(ask("mcp", "list").servers, []);
}

function plugins() {
  step("plugins and catalogs");
  const manifest = { name: "sample-plugin", version: "1.0.0", description: "Sample" };
  file("catalog/.claude-plugin/marketplace.json", {
    name: "sample-catalog",
    owner: { name: "Sample" },
    plugins: [{ name: "sample-plugin", source: "./plugins/sample-plugin" }],
  });
  file("catalog/plugins/sample-plugin/.claude-plugin/plugin.json", manifest);
  file(
    "catalog/plugins/sample-plugin/skills/sample/SKILL.md",
    "---\nname: sample\ndescription: Sample skill\n---\nBody.\n",
  );
  const mine = (answer) => answer.catalogs.filter((entry) => entry.name === "sample-catalog");
  const added = ask("plugins", "catalogs", "add", "--path", join(scratch, "catalog"), "--yes");
  const [{ id }] = mine(added);
  ask("plugins", "catalogs", "list");
  ask("plugins", "catalogs", "inspect", id);
  ask("plugins", "catalogs", "refresh", id);
  const { digest } = ask("plugins", "inspect", id, "sample-plugin").inspection;
  const reviewed = [id, "sample-plugin", "--review-digest", digest, "--yes"];
  ask("plugins", "install", ...reviewed);
  poracode(["plugins", "list"]);
  ask("plugins", "enable", "sample-plugin", "--yes");
  ask("plugins", "disable", "sample-plugin", "--yes");
  ask("plugins", "update", ...reviewed);
  ask("plugins", "remove", "sample-plugin", "--yes");
  ask("plugins", "refresh");
  assert.deepEqual(mine(ask("plugins", "catalogs", "remove", id, "--yes")), []);
}

const lines = (text) =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
// A runtime that offers approval policies must be given one.
const policy = ["--approval-policy", "never"];

function tasks(kind) {
  step("tasks");
  const at = ["--directory", project, "--provider", kind];
  const choices = lines(poracode(["run", ...at, "--options", "--format", "json"]).out)[0];
  assert.deepEqual(
    choices.models.map((model) => model.id),
    ["alpha", "beta"],
  );
  // A folder reached through a link stays the folder that was asked for.
  mkdirSync(join(scratch, "link-target"));
  const linked = join(scratch, "linked");
  symlinkSync(join(scratch, "link-target"), linked, "junction");
  poracode(["run", "--directory", linked, "--provider", kind, "--options"]);

  const events = lines(
    poracode(["run", ...at, ...policy, "--model", "alpha", "--format", "json", "Say hello"]).out,
  );
  const types = new Set(events.map((event) => event.type));
  for (const type of ["text.delta", "tool.started", "tool.completed"])
    assert(types.has(type), `the events have no ${type}`);
  const last = events.at(-1);
  assert.equal(last.type, "run.finished");
  assert.deepEqual(
    [last.state, last.historyCommitted, last.retirementConfirmed],
    ["completed", true, true],
  );
  const session = events[0].threadId;

  // Without a model the program reads the choices and takes the default.
  assert.match(poracode(["run", ...at, ...policy, "Say hello"]).out, /\[slw-t1-done\]/u);
  assert.match(poracode(["run", "--session", session, "Say more"]).out, /-done\]/u);
  assert.match(
    poracode(["run", ...at, ...policy, "--prompt-stdin"], { input: "From a pipe\n" }).out,
    /-done\]/u,
  );
  const note = file("project/note.txt", "note\n");
  assert.match(
    poracode(["run", ...at, ...policy, "--model", "beta", "--file", note, "Read"]).out,
    /-done\]/u,
  );
  refuse(["run", ...at, ...policy, "--model", "missing", "Say hello"], /model/iu);
  return session;
}

function repositories(kind) {
  step("tasks in several repositories");
  const workspace = join(scratch, "acme");
  const git = (cwd, ...line) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...line],
      {
        cwd,
        encoding: "utf8",
        stdio: "pipe",
      },
    ).trim();
  for (const name of ["api", "web-app"]) {
    const path = join(workspace, name);
    mkdirSync(path, { recursive: true });
    git(path, "init", "-b", "main");
    writeFileSync(join(path, "note.txt"), `${name} main\n`);
    git(path, "add", ".");
    git(path, "commit", "-m", "Start");
  }
  const web = join(workspace, "web-app");
  git(web, "checkout", "-b", "release@2");
  writeFileSync(join(web, "note.txt"), "web-app release\n");
  git(web, "commit", "-am", "Release");
  git(web, "checkout", "main");

  const task = (folder, ...repos) => [
    ...["run", "--directory", folder, "--provider", kind, ...policy, "--model", "alpha"],
    ...repos.flatMap((repo) => ["--repo", repo]),
    ...["--format", "json", "Say hello"],
  ];
  refuse(task(workspace, "mobile"), /Known repositories: api, web-app/u);
  refuse(task(workspace, "api@missing"), /api/u);
  refuse(task(project, "project"), /has one repository/u);
  const events = lines(poracode(task(workspace, "api", "web-app@release@2")).out);
  assert.equal(events.at(-1).state, "completed");
  // Git names the checkout the host made for each repository.
  const checkout = (name) =>
    git(join(workspace, name), "worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))[1]
      .slice("worktree ".length);
  const [api, webApp] = [checkout("api"), checkout("web-app")];
  assert.equal(dirname(webApp), dirname(api));
  assert.equal(readFileSync(join(api, "note.txt"), "utf8").trim(), "api main");
  assert.equal(readFileSync(join(webApp, "note.txt"), "utf8").trim(), "web-app release");
  assert.equal(git(web, "branch", "--show-current"), "main");
  assert.equal(git(webApp, "branch", "--show-current"), git(api, "branch", "--show-current"));
}

/** Answers the first question of a program on a terminal of its own. */
const ANSWER = `
import os, pty, select, sys, time
pid, terminal = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
seen, answered, end = b"", 0, time.time() + 90
while time.time() < end:
    if not select.select([terminal], [], [], 1)[0]: continue
    try: data = os.read(terminal, 65536)
    except OSError: break
    if not data: break
    seen += data
    asked = seen.count(b"Choose a number")
    while answered < asked:
        os.write(terminal, b"1\\r")
        answered += 1
sys.stdout.buffer.write(seen)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;

function questions() {
  step("a task that asks for permission");
  const kind = addAgent("asking", { STRUCTURED_LOAD_PERMISSION: "1" });
  const task = ["run", "--directory", project, "--provider", kind, "--model", "alpha"];
  task.push("--approval-policy", "default");
  refuse([...task, "Ask me"], /permission|approval|review/iu);
  if (windows) return;
  commands += 1;
  const run = spawnSync("python3", ["-c", ANSWER, cli, ...task, "--interactive", "Ask me"], {
    env,
    cwd: scratch,
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /Allow/u);
  assert.match(run.stdout, /\[slw-t1-done\]/u);
}

function sessions(session) {
  step("saved sessions");
  assert(ask("sessions", "list").sessions.some((entry) => entry.id === session));
  ask("sessions", "rename", session, "--title", "Qualified run");
  assert.equal(ask("sessions", "inspect", session).session.title, "Qualified run");
  ask("sessions", "done", session, "--yes");
  ask("sessions", "reopen", session);
  ask("sessions", "archive", session, "--yes");
  ask("sessions", "unarchive", session);
  ask("sessions", "stop", session, "--yes");
  const saved = join(scratch, "export.json");
  poracode(["sessions", "export", session, "--output", saved]);
  const text = readFileSync(saved, "utf8");
  JSON.parse(text);
  assert.match(text, /\[slw-t1-done\]/u);
  assert(!text.includes(SECRET), "the export contains a secret");
  const undated = (value) => ({ ...JSON.parse(value), exportedAt: null });
  assert.deepEqual(undated(poracode(["sessions", "export", session]).out), undated(text));
}

function standalone(kind) {
  step("a task without a host");
  const text = poracode([
    ...["run", "--standalone", "--directory", project, "--provider", kind],
    ...[...policy, "--model", "alpha", "Say hello"],
  ]).out;
  assert.match(text, /-done\]/u);
  refuse(["projects", "list"], /./u);
}

async function started(host) {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    assert.equal(host.exitCode, null, "the host ended before it answered");
    const run = spawnSync(cli, ["status", "--details", "--json"], { env, encoding: "utf8" });
    const endpoint = run.status === 0 ? JSON.parse(run.stdout).status?.endpoint : null;
    if (endpoint) return endpoint;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error("The host did not answer.");
}

const host = spawn(cli, ["serve", "--no-open"], { env, cwd: scratch, stdio: "ignore" });
const ended = new Promise((done) => host.once("exit", done));
let failed = false;
try {
  const address = await started(host);
  projects();
  const kind = providers();
  await pairings(address);
  mcp();
  plugins();
  const session = tasks(kind);
  repositories(kind);
  questions();
  sessions(session);
  poracode(["stop"]);
  await ended;
  standalone(kind);
  process.stdout.write(`${commands} commands answered by the real host.\n`);
} catch (error) {
  failed = true;
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.stdout.write(
    `${spawnSync(cli, ["logs", "--lines", "40"], { env, encoding: "utf8" }).stdout}\n`,
  );
} finally {
  if (host.exitCode === null && host.signalCode === null) {
    spawnSync(cli, ["stop"], { env, timeout: 60_000 });
    host.kill();
    await ended;
  }
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
if (failed) process.exitCode = 1;
