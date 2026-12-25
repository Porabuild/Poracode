// Contract between the CLI's admin schemas and the host that answers them. Each
// reply is checked with the schema or renderer the CLI itself uses, so a field
// the host drops or renames fails here instead of in front of a user.
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { customAcpAgentResultSchema } from "@/shared/contracts/customAcpAgents";
import { hostAdminCatalogResultSchema } from "@/shared/contracts/hostPluginCatalog";
import {
  hostRunCommandSchema,
  hostRunDirectoryOptionsSchema,
  hostRunEventSchema,
  hostRunRepositoriesSchema,
} from "@/shared/contracts/hostRun";
import {
  hostAdminMcpAuthLogoutSchema,
  hostAdminMcpAuthStatusSchema,
  hostAdminMcpCreationCheckSchema,
  hostAdminMcpPreparationSchema,
  hostAdminProfileCreationCheckSchema,
  hostAdminProfilePreparationSchema,
  type HostAdminCommand,
} from "@/shared/hostAdminProtocol";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { connectHostAdministration } from "./cliAdmin";
import { renderAdminResult } from "./cliAdminOutput";
import { parsePluginCatalogCli, runPluginCatalogCli } from "./cliPluginCatalog";
import { parseRunCli, runRunCli } from "./cliRun";
import { parseSessionExportCli, runSessionExportCli } from "./cliSessionExport";
import { createHeadlessRemoteHost, type HeadlessRemoteHost } from "./createHeadlessRemoteHost";

const FIXTURE_AGENT = join(
  import.meta.dirname,
  "../../tests/native-e2e/fixtures/structured-load-agent.mjs",
);
const SECRET = "conformance-secret-value";
const HOOK_TIMEOUT_MS = 90_000;
const TEST_TIMEOUT_MS = 90_000;

type Request = Awaited<ReturnType<typeof connectHostAdministration>>;

class Capture extends Writable {
  readonly chunks: Buffer[] = [];
  override _write(chunk: Buffer, _encoding: string, done: () => void) {
    this.chunks.push(Buffer.from(chunk));
    done();
  }
  text() {
    return Buffer.concat(this.chunks).toString("utf8");
  }
  lines() {
    return this.text()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

/** A terminal that picks the first offered option when the CLI asks. */
function answeringTerminal() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const prompts: string[] = [];
  const stderr = Object.assign(
    new Writable({
      write(chunk, _encoding, done) {
        prompts.push(String(chunk));
        if (String(chunk).includes("Choose a number")) setImmediate(() => stdin.write("1\n"));
        done();
      },
    }),
    { isTTY: true },
  );
  return { stdin, stderr, prompts };
}

describe.skipIf(!tryResolveHostdBinary())("host administration replies (real hostd)", () => {
  let root: string;
  let project: string;
  let linked: string;
  let host: HeadlessRemoteHost;
  let baseUrl: string;
  let request: Request;
  let agentKind: string;
  let threadId: string;

  /** Sends a command and validates the reply the way `poracode` prints it. */
  async function checked(command: HostAdminCommand) {
    const data = await request(command);
    renderAdminResult(command, data);
    expect(JSON.stringify(data)).not.toContain(SECRET);
    return data as Record<string, unknown>;
  }

  async function run(args: string[]) {
    const input = parseRunCli(["run", ...args]);
    if (!input) throw new Error("Not a run command.");
    const stdout = new Capture();
    await runRunCli(input, async () => request, {
      stdout,
      stdin: new PassThrough(),
      stderr: new PassThrough(),
    });
    expect(stdout.text()).not.toContain(SECRET);
    return stdout;
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "poracode-admin-contract-"));
    project = join(root, "project");
    mkdirSync(project);
    // A directory reached through a link must stay the directory that was asked for.
    mkdirSync(join(root, "link-target"));
    linked = join(root, "linked-project");
    symlinkSync(join(root, "link-target"), linked, "junction");
    vi.stubEnv("PORACODE_MOCK_AGENTS", "");
    // Provider probes must not read the developer's own logins or settings.
    const home = join(root, "home");
    mkdirSync(home);
    for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME"])
      vi.stubEnv(name, home);
    const profile = join(realpathSync.native(root), "profile");
    host = await createHeadlessRemoteHost({
      appVersion: "9.9.9-test",
      baseDir: profile,
      supervisorPath: "/fixture/supervisor.cjs",
      wslHelpersDir: "/fixture/wsl",
      environmentKey: Buffer.alloc(32, 7).toString("base64"),
      host: "127.0.0.1",
      port: 0,
    });
    baseUrl = (await host.start()).localHttpBaseUrl;
    request = await connectHostAdministration(profile);
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await host?.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }, HOOK_TIMEOUT_MS);

  it(
    "answers project commands",
    async () => {
      const added = await checked({ action: "projects-add", path: project });
      expect(added).toMatchObject({ created: true, project: { location: { path: project } } });
      const again = await checked({ action: "projects-add", path: project });
      expect(again.created).toBe(false);
      await checked({ action: "projects-list", limit: 50 });
      await checked({
        action: "projects-inspect",
        projectId: (added.project as { id: string }).id,
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers custom agent and provider commands",
    async () => {
      const identity = { version: 1 as const };
      const addition = {
        id: "conformance-agent",
        displayName: "Conformance agent",
        definition: {
          binary: process.execPath,
          args: [FIXTURE_AGENT],
          cwd: "project" as const,
          authMode: "none" as const,
          capabilities: { models: ["alpha", "beta"] },
        },
      };
      const custom = async (
        command: Extract<HostAdminCommand, { action: "custom-providers" }>["command"],
      ) => {
        const data = await checked({ action: "custom-providers", command });
        return customAcpAgentResultSchema.parse(data);
      };
      await custom({
        ...identity,
        action: "check-add",
        ...addition,
        environmentNames: ["FIXTURE_SECRET"],
      });
      const added = await custom({
        ...identity,
        action: "add",
        ...addition,
        environment: {
          FIXTURE_SECRET: SECRET,
          STRUCTURED_LOAD_RATE_PER_SEC: "0",
          STRUCTURED_LOAD_MODELS: "alpha,beta",
        },
      });
      if (added.action !== "add") throw new Error("Unexpected custom agent reply.");
      agentKind = added.agent.kind;
      await custom({ ...identity, action: "list" });
      const inspected = await custom({ ...identity, action: "inspect", id: addition.id });
      if (inspected.action !== "inspect") throw new Error("Unexpected custom agent reply.");
      await custom({
        ...identity,
        action: "configure",
        id: addition.id,
        expectedRevision: inspected.agent.revision,
        displayName: "Renamed conformance agent",
      });

      const listedProviders = await checked({ action: "providers-list" });
      expect(listedProviders.providers).toEqual(expect.any(Array));
      await checked({ action: "providers-inventory", refresh: false });
      await checked({ action: "providers-inventory", refresh: true });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers profile and account commands",
    async () => {
      const drivers = await checked({ action: "providers-drivers" });
      expect(drivers.drivers).not.toHaveLength(0);
      const profile = {
        id: "conformance-profile",
        driver: "claude",
        displayName: "Contract",
        config: { configDir: join(root, "claude-profile") },
      };
      hostAdminProfileCreationCheckSchema.parse(
        await checked({
          action: "providers-check-add",
          profile,
          environmentNames: ["ANTHROPIC_API_KEY"],
        }),
      );
      await checked({
        action: "providers-add",
        profile: { ...profile, environment: { ANTHROPIC_API_KEY: { value: SECRET } } },
      });
      const prepared = hostAdminProfilePreparationSchema.parse(
        await checked({ action: "providers-prepare-configuration", instanceId: profile.id }),
      );
      await checked({
        action: "providers-configure-checked",
        instanceId: profile.id,
        expectedProfileRevision: prepared.profileRevision,
        displayName: "Contract renamed",
      });
      await checked({ action: "providers-configure", instanceId: profile.id, enabled: false });
      await checked({
        action: "providers-unset-environment",
        instanceId: profile.id,
        names: ["ANTHROPIC_API_KEY"],
      });
      await checked({ action: "providers-remove", instanceId: profile.id });

      await checked({ action: "auth-methods", agentKind });
      // This agent keeps no saved credentials; the refusal must say so.
      await expect(request({ action: "auth-accounts", agentKind })).rejects.toThrow(
        "does not support credential management",
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers pairing and client commands",
    async () => {
      const grant = await checked({ action: "pairings-create", label: "contract", ttlMs: 60_000 });
      expect(new URL(String(grant.pairingUrl)).protocol).toMatch(/^https?:$/u);
      expect(new URL(String(grant.localPairingUrl)).hostname).toBe("127.0.0.1");
      await checked({ action: "pairings-list" });
      const hash = new URL(String(grant.localPairingUrl)).hash;
      const token = new URLSearchParams(hash.slice(hash.indexOf("?") + 1).replace(/^#/u, "")).get(
        "token",
      );
      const exchanged = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grantType: "pairing-token", credential: token }),
      });
      expect(exchanged.status).toBe(200);
      const { sessionId } = (await exchanged.json()) as { sessionId: string };
      const clients = await checked({ action: "clients-list" });
      expect(clients.clients).toEqual([expect.objectContaining({ id: sessionId })]);
      await checked({ action: "clients-revoke", sessionId });

      const unused = await checked({ action: "pairings-create", preset: "viewer", ttlMs: 60_000 });
      await checked({ action: "pairings-revoke", pairingId: String(unused.id) });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers MCP commands",
    async () => {
      const server = {
        id: "contract-mcp",
        name: "contract",
        description: "",
        enabled: true,
        timeoutMs: 30_000,
        disabledTools: [],
        transport: { type: "http" as const, url: "https://mcp.invalid/mcp", headers: {} },
      };
      hostAdminMcpCreationCheckSchema.parse(
        await checked({ action: "mcp-check-add", serverId: server.id, name: server.name }),
      );
      await checked({
        action: "mcp-add",
        server: { ...server, transport: { ...server.transport, headers: { "x-key": SECRET } } },
      });
      await checked({ action: "mcp-list" });
      await checked({ action: "mcp-inspect", serverId: server.id });
      const prepared = hostAdminMcpPreparationSchema.parse(
        await checked({ action: "mcp-prepare-configuration", serverId: server.id }),
      );
      await checked({
        action: "mcp-configure-checked",
        server,
        expectedServerRevision: prepared.serverRevision,
      });
      await checked({ action: "mcp-set-enabled", serverId: server.id, enabled: false });
      const status = hostAdminMcpAuthStatusSchema.parse(
        await checked({ action: "mcp-auth-status", serverId: server.id }),
      );
      hostAdminMcpAuthLogoutSchema.parse(
        await checked({
          action: "mcp-auth-logout",
          serverId: server.id,
          expectedServerRevision: status.serverRevision,
        }),
      );
      await checked({ action: "mcp-remove", serverId: server.id });
      expect((await checked({ action: "mcp-list" })).servers).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers plugin and catalog commands",
    async () => {
      const catalog = join(root, "catalog");
      const entry = join(catalog, "plugins", "contract-plugin");
      mkdirSync(join(catalog, ".claude-plugin"), { recursive: true });
      mkdirSync(join(entry, ".claude-plugin"), { recursive: true });
      mkdirSync(join(entry, "skills", "contract"), { recursive: true });
      writeFileSync(
        join(catalog, ".claude-plugin", "marketplace.json"),
        JSON.stringify({
          name: "contract-catalog",
          owner: { name: "Contract" },
          plugins: [{ name: "contract-plugin", source: "./plugins/contract-plugin" }],
        }),
      );
      writeFileSync(
        join(entry, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "contract-plugin", version: "1.0.0", description: "Contract" }),
      );
      writeFileSync(
        join(entry, "skills", "contract", "SKILL.md"),
        "---\nname: contract\ndescription: Contract skill\n---\nBody.\n",
      );

      // The CLI's own command path checks more than the reply schema.
      const cli = async (args: string[]) => {
        const input = parsePluginCatalogCli(["plugins", ...args, "--json"]);
        const printed = vi.spyOn(process.stdout, "write").mockImplementation((chunk, ...rest) => {
          rest.find((value) => typeof value === "function")?.();
          output.push(String(chunk));
          return true;
        });
        const output: string[] = [];
        try {
          await runPluginCatalogCli(input!, async () => request);
        } finally {
          printed.mockRestore();
        }
        return hostAdminCatalogResultSchema.parse(JSON.parse(output.join("")));
      };
      await checked({ action: "plugins-list" });
      await checked({ action: "plugins-refresh" });
      const added = await cli(["catalogs", "add", "--path", catalog, "--yes"]);
      const mine = (catalogs: typeof added.catalogs) =>
        catalogs.filter((candidate) => candidate.name === "contract-catalog");
      const catalogId = mine(added.catalogs)[0]!.id;
      await cli(["catalogs", "list"]);
      await cli(["catalogs", "inspect", catalogId]);
      await cli(["catalogs", "refresh", catalogId]);
      const target = [catalogId, "contract-plugin"];
      const { inspection } = await cli(["inspect", ...target]);
      const reviewed = ["--review-digest", inspection!.digest, "--yes"];
      await cli(["install", ...target, ...reviewed]);
      await checked({ action: "plugins-list" });
      await cli(["enable", "contract-plugin", "--yes"]);
      await cli(["disable", "contract-plugin", "--yes"]);
      await cli(["update", ...target, ...reviewed]);
      await cli(["remove", "contract-plugin", "--yes"]);
      const removed = await cli(["catalogs", "remove", catalogId, "--yes"]);
      expect(mine(removed.catalogs)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "runs a task through options, events, final text, resume and files",
    async () => {
      // A runtime that advertises approval policies must be given one.
      const policy = ["--approval-policy", "never"];
      const target = ["--directory", project, "--provider", agentKind];
      const options = (await run([...target, "--options", "--format", "json"])).lines();
      expect(options[0]).toMatchObject({ agentKind, models: [{ id: "alpha" }, { id: "beta" }] });
      hostRunDirectoryOptionsSchema.parse(
        await request({
          action: "run-directory-options",
          directory: linked,
          agentKind,
        }),
      );
      await run(["--directory", linked, "--provider", agentKind, "--options"]);

      const events = (
        await run([...target, ...policy, "--model", "alpha", "--format", "json", "Say hello"])
      ).lines();
      threadId = String(events[0]!.threadId);
      for (const event of events) {
        const { formatVersion, scope, runId, threadId: id, ...body } = event;
        expect({ formatVersion, scope }).toEqual({ formatVersion: 2, scope: "controlled-run" });
        expect([runId, id]).toEqual([events[0]!.runId, threadId]);
        hostRunEventSchema.parse(body);
      }
      const types = events.map((event) => event.type);
      expect(types).toContain("text.delta");
      expect(types).toContain("tool.started");
      expect(types).toContain("tool.completed");
      expect(events.at(-1)).toMatchObject({
        type: "run.finished",
        state: "completed",
        historyCommitted: true,
        retirementConfirmed: true,
      });

      // No model: the CLI reads the options first and picks the default.
      const text = (await run([...target, ...policy, "Say hello"])).text();
      expect(text).toContain("[slw-t1-done]");
      const resumed = (await run(["--session", threadId, "Say more"])).text();
      expect(resumed).toContain("-done]");

      const file = join(project, "note.txt");
      writeFileSync(file, "note\n");
      const attached = (
        await run([...target, ...policy, "--model", "beta", "--file", file, "Read"])
      ).text();
      expect(attached).toContain("-done]");

      await expect(
        run([...target, ...policy, "--model", "missing-model", "Say hello"]),
      ).rejects.toThrow(/model/iu);
      await expect(
        request(
          hostRunCommandSchema.parse({ action: "run-start", runId: String(events[0]!.runId) }),
        ),
      ).rejects.toThrow("Unknown or expired CLI run");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "runs a task in several repositories",
    async () => {
      const workspace = join(root, "acme-workspace");
      const git = (cwd: string, ...args: string[]) =>
        execFileSync(
          "git",
          ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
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

      const listed = hostRunRepositoriesSchema.parse(
        await request({ action: "run-repositories", directory: workspace }),
      ).repositories;
      expect(listed.layout).toBe("folder");
      expect(listed.repositories.map((entry) => entry.name).toSorted()).toEqual(["api", "web-app"]);
      expect(
        hostRunRepositoriesSchema.parse(
          await request({ action: "run-repositories", projectId: listed.projectId }),
        ).repositories.projectId,
      ).toBe(listed.projectId);

      const task = (directory: string, ...repo: string[]) =>
        run([
          ...["--directory", directory, "--provider", agentKind, "--approval-policy", "never"],
          ...[
            "--model",
            "alpha",
            ...repo.flatMap((value) => ["--repo", value]),
            "--format",
            "json",
          ],
          "Say hello",
        ]);
      const sessions = async () =>
        (await checked({ action: "sessions-list", limit: 50 })).sessions as unknown[];
      const before = (await sessions()).length;
      await expect(task(workspace, "mobile")).rejects.toThrow("Known repositories: api, web-app");
      await expect(task(workspace, "api@missing")).rejects.toThrow(/api/u);
      await expect(task(project, "project")).rejects.toThrow("has one repository");
      expect(await sessions()).toHaveLength(before);

      const events = (await task(workspace, "api", "web-app@release@2")).lines();
      expect(events.at(-1)).toMatchObject({ type: "run.finished", state: "completed" });
      // Git names the checkout the host made for each repository.
      const checkout = (name: string) =>
        git(join(workspace, name), "worktree", "list", "--porcelain")
          .split("\n")
          .filter((line) => line.startsWith("worktree "))
          .map((line) => line.slice("worktree ".length))[1]!;
      const [api, webApp] = [checkout("api"), checkout("web-app")];
      expect(dirname(webApp)).toBe(dirname(api));
      expect(readFileSync(join(api, "note.txt"), "utf8")).toBe("api main\n");
      expect(readFileSync(join(webApp, "note.txt"), "utf8")).toBe("web-app release\n");
      expect(git(web, "branch", "--show-current")).toBe("main");
      const branch = git(api, "branch", "--show-current");
      expect(branch).not.toBe("main");
      expect(git(webApp, "branch", "--show-current")).toBe(branch);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "stops or reviews a run that asks for permission",
    async () => {
      const added = customAcpAgentResultSchema.parse(
        await checked({
          action: "custom-providers",
          command: {
            version: 1,
            action: "add",
            id: "asking-agent",
            displayName: "Asking agent",
            definition: {
              binary: process.execPath,
              args: [FIXTURE_AGENT],
              cwd: "project",
              authMode: "none",
            },
            environment: {
              STRUCTURED_LOAD_PERMISSION: "1",
              STRUCTURED_LOAD_RATE_PER_SEC: "0",
              STRUCTURED_LOAD_MODELS: "alpha",
            },
          },
        }),
      );
      if (added.action !== "add") throw new Error("Unexpected custom agent reply.");
      const args = [
        "--directory",
        project,
        "--provider",
        added.agent.kind,
        "--model",
        "alpha",
        "--approval-policy",
        "default",
      ];
      await expect(run([...args, "Ask me"])).rejects.toThrow(/permission|approval|review/iu);

      const terminal = answeringTerminal();
      const stdout = new Capture();
      const input = parseRunCli(["run", ...args, "--interactive", "Ask me"]);
      await runRunCli(input!, async () => request, {
        stdout,
        stdin: terminal.stdin,
        stderr: terminal.stderr,
      });
      expect(terminal.prompts.join("")).toContain("Allow");
      expect(stdout.text()).toContain("[slw-t1-done]");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers saved session and export commands",
    async () => {
      const listed = await checked({ action: "sessions-list", limit: 50 });
      expect(listed.sessions).toContainEqual(expect.objectContaining({ id: threadId }));
      await checked({ action: "sessions-inspect", threadId });
      for (const change of [
        { kind: "rename" as const, title: "Contract run" },
        { kind: "done" as const },
        { kind: "reopen" as const },
        { kind: "archive" as const },
        { kind: "unarchive" as const },
      ]) {
        await checked({ action: "sessions-update", threadId, change });
      }
      await checked({ action: "sessions-stop", threadId });

      const input = parseSessionExportCli(["sessions", "export", threadId]);
      const stdout = new Capture();
      await runSessionExportCli(input!, async () => request, stdout);
      expect(() => JSON.parse(stdout.text())).not.toThrow();
      expect(stdout.text()).toContain("[slw-t1-done]");
      expect(stdout.text()).not.toContain(SECRET);
    },
    TEST_TIMEOUT_MS,
  );
});
