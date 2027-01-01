import { expect, test } from "bun:test";
import * as S from "./test-support";
import type { PromptBody } from "./test-support";
import { agentStatusSchema } from "@/shared/contracts";
import { RemoteClientError } from "@/shared/remote/client";
import { remoteProjectSchema } from "@/shared/remote/protocol/resources";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { RemoteDesktopClient } from "@/shared/remote/client";

test("plan mode refuses providers without it and toggles validate against capabilities", async () => {
  const project = remoteProjectSchema.parse({
    id: "project-1",
    name: "project",
    location: { kind: "windows", path: "C:/repo" },
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const thread = {
    id: "thread-1",
    projectId: "project-1",
    agentKind: "codex",
    presentationMode: "gui",
    config: { model: "gpt-5" },
    title: "Thread",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    archived: false,
  };
  const status = agentStatusSchema.parse({
    kind: "codex",
    label: "Codex",
    installed: true,
    authState: "authenticated",
    capabilities: {
      presentationModes: ["terminal", "gui"],
      modes: ["agent"],
      models: [{ id: "gpt-5", label: "GPT-5" }],
      fastModels: ["gpt-5"],
      thinkingModels: ["gpt-5"],
      contextSizes: [
        { id: "64k", label: "64K" },
        { id: "200k", label: "200K" },
      ],
    },
  });
  const client = {
    agentStatuses: async () => ({ windows: [status], wsl: [] }),
    settings: async () => ({ agentSettings: {} }),
    boundedProjectListPage: async () => ({ projects: [project] }),
    boundedThreadListPage: async () => ({ page: { threads: [thread] } }),
    threadRuntimeItemsPage: async () => ({ items: [], nextCursor: null }),
    sendThreadInput: async () => ({}),
  } as unknown as RemoteDesktopClient;
  const { value } = S.router(client);
  const sessionID = "ses_thread-1";

  // Plan refused: the provider advertises modes: ["agent"] only.
  const plan = await value.handle(
    new Request(`http://poracode.invalid/api/session/${sessionID}/agent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "plan" }),
    }),
  );
  expect(plan.status).toBe(400);

  // Options expose the toggle surfaces for the session's model.
  const options = (await (
    await value.handle(new Request(`http://poracode.invalid/api/session/${sessionID}/options`))
  ).json()) as {
    data: {
      fast: { offered: boolean; disabledReason?: string };
      thinking: { offered: boolean };
      contextSizes: readonly { id: string; label: string }[];
    };
  };
  expect(options.data.fast.offered).toBe(true);
  expect(options.data.thinking.offered).toBe(true);
  expect(options.data.contextSizes).toHaveLength(2);

  // Session created via POST so the options route has a sessions entry.
  const create = await value.handle(
    new Request("http://poracode.invalid/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: sessionID,
        model: { providerID: "codex", id: "gpt-5" },
      }),
    }),
  );
  expect(create.status).toBe(200);

  // Toggles set + validate.
  const set = await value.handle(
    new Request(`http://poracode.invalid/api/session/${sessionID}/options`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fast: true, thinking: false, contextSize: "64k" }),
    }),
  );
  expect(set.status).toBe(200);
  const bad = await value.handle(
    new Request(`http://poracode.invalid/api/session/${sessionID}/options`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contextSize: "bogus" }),
    }),
  );
  expect(bad.status).toBe(400);

  // The next prompt carries the toggles into ThreadConfig.
  const sent: unknown[] = [];
  (client as { sendThreadInput: (v: unknown) => Promise<unknown> }).sendThreadInput = async (
    v: unknown,
  ) => {
    sent.push(v);
    return {};
  };
  const prompt = await value.handle(
    new Request(`http://poracode.invalid/api/session/${sessionID}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text: "hi" }] }),
    }),
  );
  expect(prompt.status).toBe(200);
  expect(sent[0]).toMatchObject({
    config: { fast: true, thinking: false, contextSize: "64k" },
  });
});

test("uploads prompt attachments as file segments and refuses unsupported images", async () => {
  const project = remoteProjectSchema.parse({
    id: "project-1",
    name: "project",
    location: { kind: "windows", path: "C:/repo" },
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const thread = {
    id: "thread-1",
    projectId: "project-1",
    agentKind: "codex",
    presentationMode: "gui",
    config: { model: "gpt-5" },
    title: "Thread",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    archived: false,
  };
  const status = agentStatusSchema.parse({
    kind: "codex",
    label: "Codex",
    installed: true,
    authState: "authenticated",
    capabilities: {
      presentationModes: ["terminal", "gui"],
      modes: ["agent"],
      models: [{ id: "gpt-5", label: "GPT-5" }],
    },
  });
  const uploads: unknown[] = [];
  const sent: unknown[] = [];
  const client = {
    agentStatuses: async () => ({ windows: [status], wsl: [] }),
    settings: async () => ({ agentSettings: {} }),
    boundedProjectListPage: async () => ({ projects: [project] }),
    boundedThreadListPage: async () => ({ page: { threads: [thread] } }),
    threadRuntimeItemsPage: async () => ({ items: [], nextCursor: null }),
    uploadAttachment: async (input: unknown) => {
      uploads.push(input);
      return "/host/attachments/notes.md";
    },
    sendThreadInput: async (input: unknown) => {
      sent.push(input);
      return {};
    },
  } as unknown as RemoteDesktopClient;
  const { value } = S.router(client);

  const prompt = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        parts: [{ type: "text", text: "look at this" }],
        files: [{ uri: "data:text/plain;base64,aGVsbG8=", name: "notes.md" }],
      }),
    }),
  );
  expect(prompt.status).toBe(200);
  expect(uploads).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    segments: [
      { kind: "attachment", path: "/host/attachments/notes.md", mimeType: "text/plain" },
      { kind: "text", content: "look at this" },
    ],
  });

  // A prompt with attachments sent mid-turn steers with the same segment kind.
  const steered: unknown[] = [];
  (client as unknown as Record<string, unknown>).setPendingSteer = async (input: unknown) => {
    steered.push(input);
  };
  value.handleRemoteEvent({ type: "thread-state", threadId: "thread-1", status: "working" });
  const steeredPrompt = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        parts: [{ type: "text", text: "one more" }],
        files: [{ uri: "data:text/plain;base64,aGVsbG8=", name: "notes.md" }],
      }),
    }),
  );
  expect(steeredPrompt.status).toBe(200);
  expect(steered[0]).toMatchObject({
    segments: [
      { kind: "attachment", path: "/host/attachments/notes.md", mimeType: "text/plain" },
      { kind: "text", content: "one more" },
    ],
  });
  value.handleRemoteEvent({ type: "thread-state", threadId: "thread-1", status: "idle" });

  // Refuse images when the provider cannot consume them inline.
  (status as { capabilities: Record<string, unknown> }).capabilities = {
    ...status.capabilities,
    readsImageAttachmentsFromHost: false,
  };
  const refused = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        parts: [{ type: "text", text: "see this" }],
        files: [{ uri: "data:image/png;base64,aGVsbG8=", name: "shot.png" }],
      }),
    }),
  );
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain("does not accept image attachments");
});

test("implicit follow-ups use the current host setting and explicit delivery wins", async () => {
  const calls: { name: string; payload: unknown }[] = [];
  let settingsReads = 0;
  let followUpBehavior: "steer" | "queue" = "queue";
  const client = S.promptClient({
    settings: async () => {
      if (++settingsReads === 1) throw new Error("Temporary settings failure");
      return { agentSettings: {}, followUpBehavior };
    },
    setPendingSteer: async (payload: unknown) => calls.push({ name: "steer", payload }),
    callRemoteProcedure: async (name: string, payload: unknown) => {
      calls.push({ name, payload });
      return null;
    },
  });
  const home = await mkdtemp(join(tmpdir(), "poracode-delivery-"));
  const prev = process.env.PORACODE_TUI_HOME;
  process.env.PORACODE_TUI_HOME = home;
  try {
    const { value } = S.router(client, home);
    S.working(value);
    const post = (body: PromptBody) =>
      value.handle(
        new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: { providerID: "codex", id: "m1" }, ...body }),
        }),
      );

    expect((await post({ text: "fallback" })).status).toBe(200);
    expect(calls.at(-1)?.name).toBe("steer");

    expect((await post({ text: "q1" })).status).toBe(200);
    expect(calls.at(-1)?.name).toBe("queueThreadFollowUp");

    followUpBehavior = "steer";
    expect((await post({ text: "live preference" })).status).toBe(200);
    expect(calls.at(-1)?.name).toBe("steer");

    followUpBehavior = "queue";
    expect((await post({ text: "s1", delivery: "steer" })).status).toBe(200);
    expect(calls.at(-1)?.name).toBe("steer");

    followUpBehavior = "steer";
    calls.length = 0;
    expect((await post({ text: "q2", delivery: "queue" })).status).toBe(200);
    expect(calls[0]).toMatchObject({
      name: "queueThreadFollowUp",
      payload: { threadId: "thread-1", prompt: "q2" },
    });
    expect(settingsReads).toBe(3);
  } finally {
    if (prev === undefined) delete process.env.PORACODE_TUI_HOME;
    else process.env.PORACODE_TUI_HOME = prev;
    await rm(home, { recursive: true, force: true });
  }
});

test("queue on an old host answers 501 and never steers", async () => {
  let steered = false;
  const client = S.promptClient({
    setPendingSteer: async () => {
      steered = true;
    },
    callRemoteProcedure: async () => {
      throw new RemoteClientError("unknown procedure", 404, "unknown_procedure");
    },
  });
  const { value } = S.router(client);
  S.working(value);
  const response = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "q", delivery: "queue" } satisfies PromptBody),
    }),
  );
  expect(response.status).toBe(501);
  expect(await response.json()).toMatchObject({ error: { code: "unsupported" } });
  expect(steered).toBe(false);
});

test("steer declines an open approval first; queue leaves it alone", async () => {
  const order: string[] = [];
  const approvalItem = {
    id: "pending_request:perm-1",
    type: "pending_request",
    state: "started",
    streams: {},
    payload: {
      requestId: "perm-1",
      requestType: "command_execution_approval",
      payload: {
        summary: "Run command?",
        options: [
          { optionId: "allow", label: "Allow" },
          { optionId: "deny", label: "Deny" },
        ],
      },
    },
  };
  const client = S.promptClient({
    threadRuntimeItemsPage: async () => ({ items: [approvalItem], nextCursor: null }),
    resolveRequest: async () => order.push("resolve"),
    setPendingSteer: async () => order.push("steer"),
    callRemoteProcedure: async (name: string) => {
      order.push(name);
      return null;
    },
  });
  const home = await mkdtemp(join(tmpdir(), "poracode-approval-"));
  const prev = process.env.PORACODE_TUI_HOME;
  process.env.PORACODE_TUI_HOME = home;
  try {
    const { value } = S.router(client, home);
    S.working(value);
    const post = (body: PromptBody) =>
      value.handle(
        new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    expect((await post({ text: "go", delivery: "steer" })).status).toBe(200);
    expect(order).toEqual(["resolve", "steer"]);

    order.length = 0;
    expect((await post({ text: "go2", delivery: "queue" })).status).toBe(200);
    expect(order).toEqual(["queueThreadFollowUp"]);
  } finally {
    if (prev === undefined) delete process.env.PORACODE_TUI_HOME;
    else process.env.PORACODE_TUI_HOME = prev;
    await rm(home, { recursive: true, force: true });
  }
});

test("file: mention maps to a project-relative segment; outside and bad schemes refuse", async () => {
  const sent: unknown[] = [];
  const home = await mkdtemp(join(tmpdir(), "poracode-file-mention-"));
  const prev = process.env.PORACODE_TUI_HOME;
  process.env.PORACODE_TUI_HOME = home;
  // The inside/outside URIs are built from the running platform's paths so the
  // test's file:// URLs decode to real project-relative locations on any OS.
  const isWindows = process.platform === "win32";
  const projectPath = isWindows ? "C:/repo" : "/repo";
  const insideUri = pathToFileURL(isWindows ? "C:/repo/src/notes.md" : "/repo/src/notes.md").href;
  const outsideUri = pathToFileURL(isWindows ? "C:/other/secret.md" : "/other/secret.md").href;
  const client2 = S.promptClient({
    sendThreadInput: async (input: unknown) => {
      sent.push(input);
      return {};
    },
    ...(isWindows
      ? {}
      : {
          boundedProjectListPage: async () => ({
            projects: [
              remoteProjectSchema.parse({
                id: "project-1",
                name: "project",
                location: { kind: "posix", path: projectPath },
                createdAt: "2026-01-01T00:00:00.000Z",
              }),
            ],
          }),
        }),
  });
  try {
    const { value } = S.router(client2, home, undefined, projectPath);
    const post = (body: PromptBody) =>
      value.handle(
        new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    const inside = await post({
      text: "read this",
      files: [{ uri: insideUri, name: "notes.md" }],
    });
    expect(inside.status).toBe(200);
    expect(sent.at(-1)).toMatchObject({
      segments: [
        { kind: "file", path: "src/notes.md" },
        { kind: "text", content: "read this" },
      ],
    });

    const outside = await post({
      text: "read that",
      files: [{ uri: outsideUri, name: "secret.md" }],
    });
    expect(outside.status).toBe(200);
    expect(sent.at(-1)).not.toHaveProperty("segments");

    const bad = await post({
      text: "hmm",
      files: [{ uri: "ftp://example.com/x.png", name: "x.png" }],
    });
    expect(bad.status).toBe(400);
  } finally {
    if (prev === undefined) delete process.env.PORACODE_TUI_HOME;
    else process.env.PORACODE_TUI_HOME = prev;
    await rm(home, { recursive: true, force: true });
  }
});

test("auto-title renames a standalone thread after generation", async () => {
  const calls: { name: string; payload: unknown }[] = [];
  const { client } = S.titleClient({ calls });
  const { response } = await S.runPrompt(client);
  expect(response.status).toBe(200);
  expect(calls).toContainEqual(
    expect.objectContaining({
      name: "generateTitle",
      payload: expect.objectContaining({ agentKind: "codex", prompt: "first prompt ever" }),
    }),
  );
  expect(calls).toContainEqual({
    name: "command",
    payload: { kind: "rename", threadId: "thread-new", title: "Generated Title" },
  });
});

test("desktop owner (browserPanel) skips auto-title", async () => {
  const calls: { name: string; payload: unknown }[] = [];
  const { client } = S.titleClient({ calls, describeHost: { browserPanel: true } });
  const { response } = await S.runPrompt(client);
  expect(response.status).toBe(200);
  expect(calls.some((call) => call.name === "generateTitle")).toBe(false);
});

test("a user rename during generation wins over auto-title", async () => {
  const calls: { name: string; payload: unknown }[] = [];
  const { client } = S.titleClient({
    calls,
    titlesAfterStart: ["first prompt ever", "User-chosen name"],
  });
  const { response } = await S.runPrompt(client);
  expect(response.status).toBe(200);
  expect(calls.some((call) => call.name === "generateTitle")).toBe(true);
  expect(calls.some((call) => call.name === "command")).toBe(false);
});

test("disabled title generation skips auto-title", async () => {
  const calls: { name: string; payload: unknown }[] = [];
  const { client } = S.titleClient({
    calls,
    settings: { agentSettings: {}, titleGenProvider: "disabled" },
  });
  const { response } = await S.runPrompt(client);
  expect(response.status).toBe(200);
  expect(calls.some((call) => call.name === "generateTitle")).toBe(false);
});

test("a specific provider forwards its selection", async () => {
  const calls: { name: string; payload: unknown }[] = [];
  const selection = { model: "m2", effort: "high" };
  const { client } = S.titleClient({
    calls,
    settings: { agentSettings: {}, titleGenProvider: "other", titleGenSelection: selection },
  });
  const { response } = await S.runPrompt(client);
  expect(response.status).toBe(200);
  expect(calls).toContainEqual(
    expect.objectContaining({
      name: "generateTitle",
      payload: expect.objectContaining({
        agentKind: "other",
        prompt: "first prompt ever",
        selection,
      }),
    }),
  );
});

test("explicit empty-title PATCH generates from the first prompt", async () => {
  const calls: { name: string; payload: unknown }[] = [];
  const { client } = S.titleClient({ calls, threadsAlways: true });
  const { value } = S.router(client);
  const response = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-new", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "" }),
    }),
  );
  expect(response.status).toBe(204);
  expect(calls).toContainEqual(
    expect.objectContaining({
      name: "generateTitle",
      payload: expect.objectContaining({ agentKind: "codex", prompt: "first prompt ever" }),
    }),
  );
  expect(calls).toContainEqual({
    name: "command",
    payload: { kind: "rename", threadId: "thread-new", title: "Generated Title" },
  });
});

test("compact goes through the slash command only when declared", async () => {
  const calls: { name: string; payload: unknown }[] = [];
  const { client } = S.titleClient({
    calls,
    threadsAlways: true,
    commands: [{ id: "compact", description: "compact" }],
  });
  const { value } = S.router(client);
  const ok = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-new/compact", { method: "POST" }),
  );
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ data: { type: "compaction" } });

  const calls2: { name: string; payload: unknown }[] = [];
  const { client: client2 } = S.titleClient({ calls: calls2, threadsAlways: true, commands: [] });
  const { value: value2 } = S.router(client2);
  const no = await value2.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-new/compact", { method: "POST" }),
  );
  expect(no.status).toBe(400);
  expect(await no.json()).toMatchObject({ error: { code: "unsupported" } });
});

test("send preserves host config fields; model change drops selectionBinding; new threads get MCP defaults", async () => {
  const sent: unknown[] = [];
  const steered: unknown[] = [];
  const started: unknown[] = [];
  const thread = {
    ...S.promptFixture.thread,
    config: {
      model: "m1",
      crossagentMcp: true,
      executionEnvironment: { kind: "wsl", distro: "Ubuntu" },
      mcpServerOverrides: { exa: { url: "x" } },
      approvalsReviewer: { model: "r1" },
      importedFrom: "import-1",
      selectionBinding: { model: "m1" },
      workflows: true,
    },
  };
  const statusB = agentStatusSchema.parse({
    ...(JSON.parse(JSON.stringify(S.promptFixture.status)) as Record<string, unknown>),
    capabilities: {
      ...(JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)) as Record<
        string,
        unknown
      >),
      models: [
        { id: "m1", label: "M1" },
        { id: "m2", label: "M2" },
      ],
      workflowModels: ["m1"],
    },
  });
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [statusB], wsl: [] }),
    settings: async () => ({
      agentSettings: {},
      enabledMcpServers: { crossagents: true },
      disabledBuiltInMcpServers: {},
    }),
    boundedThreadListPage: async () => ({ page: { threads: [thread] } }),
    sendThreadInput: async (payload: unknown) => {
      sent.push(payload);
      return {};
    },
    setPendingSteer: async (payload: unknown) => steered.push(payload),
    startNewThread: async (payload: unknown) => started.push(payload),
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  S.working(value);
  const post = (body: PromptBody, sessionID = "ses_thread-1") =>
    value.handle(
      new Request(`http://poracode.invalid/api/session/${sessionID}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  expect((await post({ text: "steer me" })).status).toBe(200);
  expect(steered.at(-1)).toMatchObject({
    config: {
      model: "m1",
      crossagentMcp: true,
      executionEnvironment: { kind: "wsl", distro: "Ubuntu" },
      mcpServerOverrides: { exa: { url: "x" } },
      approvalsReviewer: { model: "r1" },
      importedFrom: "import-1",
      selectionBinding: { model: "m1" },
      workflows: true,
    },
  });

  // Model change drops the stale binding (and a workflow mode m2 lacks) but keeps the rest.
  expect(
    (await post({ text: "steer me again", model: { providerID: "codex", id: "m2" } })).status,
  ).toBe(200);
  const changed = steered.at(-1) as { config: Record<string, unknown> };
  expect(changed.config.crossagentMcp).toBe(true);
  expect(changed.config).not.toHaveProperty("selectionBinding");
  expect(changed.config).not.toHaveProperty("workflows");

  // New thread gets the desktop standing MCP defaults.
  const fresh = await post({ text: "brand new" }, "ses_thread-new");
  expect(fresh.status).toBe(200);
  expect(started.at(-1)).toMatchObject({ config: { crossagentMcp: true } });
});

test("new threads skip MCP defaults when settings disable them", async () => {
  const started: unknown[] = [];
  const client = S.promptClient({
    settings: async () => ({
      agentSettings: {},
      enabledMcpServers: { crossagents: false },
      disabledBuiltInMcpServers: {},
    }),
    startNewThread: async (payload: unknown) => started.push(payload),
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  const response = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-new/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "no agents" }),
    }),
  );
  expect(response.status).toBe(200);
  expect(started.at(-1)).not.toMatchObject({ config: { crossagentMcp: true } });
});

test("model change to another provider stages a switch; the next prompt relaunches in place", async () => {
  const starts: unknown[] = [];
  const sends: unknown[] = [];
  const statusB = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    kind: "agent-b",
    label: "Agent B",
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      models: [{ id: "m2", label: "M2" }],
    },
  };
  const client = S.promptClient({
    agentStatuses: async () => ({
      windows: [S.promptFixture.status, statusB],
      wsl: [],
    }),
    sendThreadInput: async (payload: unknown) => {
      sends.push(payload);
      return {};
    },
    startThread: async (payload: unknown) => starts.push(payload),
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  const post = (body: unknown) =>
    value.handle(
      new Request("http://poracode.invalid/api/session/ses_thread-1/model", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const prompt = () =>
    value.handle(
      new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "continue over there" }),
      }),
    );
  // Same provider → normal selection, no switch staged.
  expect((await post({ model: { providerID: "codex", id: "m1" } })).status).toBe(204);
  // Different provider → pending switch.
  expect((await post({ model: { providerID: "agent-b", id: "m2" } })).status).toBe(204);
  // The next prompt launches in place — no sendThreadInput, no sessionRef.
  expect((await prompt()).status).toBe(200);
  expect(sends).toHaveLength(0);
  expect(starts.at(-1)).toMatchObject({
    threadId: "thread-1",
    agentKind: "agent-b",
    config: { model: "m2" },
    prompt: "continue over there",
    presentationMode: "gui",
    providerSwitch: {
      fromAgentKind: "codex",
      contextStrategy: expect.stringMatching(/^(thread-transcript|context-file)$/u),
    },
  });
  expect((starts.at(-1) as Record<string, unknown>).providerSwitch).toMatchObject({
    handoffItemId: expect.stringMatching(/^handoff-/u),
  });
  expect(starts.at(-1)).not.toHaveProperty("sessionRef");
});

test("a provider switch carries MCP tool flags when the target still resolves them", async () => {
  const starts: unknown[] = [];
  const thread = {
    ...S.promptFixture.thread,
    config: {
      model: "m1",
      crossagentMcp: true,
      browserMcp: true,
      mcpServerOverrides: { exa: { url: "x" } },
      pluginOverrides: { p: true },
      computerUse: true,
      selectionBinding: { model: "m1" },
      executionEnvironment: { kind: "wsl", distro: "Ubuntu" },
    },
  };
  const statusB = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    kind: "agent-b",
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      models: [{ id: "m2", label: "M2" }],
      mcpScope: { gui: "always" },
    },
  };
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [S.promptFixture.status, statusB], wsl: [] }),
    boundedThreadListPage: async () => ({ page: { threads: [thread] } }),
    startThread: async (payload: unknown) => starts.push(payload),
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/model", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: { providerID: "agent-b", id: "m2" } }),
    }),
  );
  const response = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "switch me" }),
    }),
  );
  expect(response.status).toBe(200);
  const cfg = (starts.at(-1) as { config: Record<string, unknown> }).config;
  expect(cfg.crossagentMcp).toBe(true);
  expect(cfg.browserMcp).toBe(true);
  expect(cfg.mcpServerOverrides).toEqual({ exa: { url: "x" } });
  expect(cfg.pluginOverrides).toEqual({ p: true });
  expect(cfg).not.toHaveProperty("computerUse");
  expect(cfg).not.toHaveProperty("selectionBinding");
  expect(cfg).not.toHaveProperty("executionEnvironment");
});

test("a provider switch refuses while the thread is busy and survives a host 409", async () => {
  const starts: unknown[] = [];
  const statusB = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    kind: "agent-b",
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      models: [{ id: "m2", label: "M2" }],
    },
  };
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [S.promptFixture.status, statusB], wsl: [] }),
    startThread: async (payload: unknown) => {
      starts.push(payload);
      const err = new Error("provider switch conflict") as Error & { status: number };
      err.status = 409;
      throw err;
    },
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  S.working(value);
  expect(
    (
      await value.handle(
        new Request("http://poracode.invalid/api/session/ses_thread-1/model", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: { providerID: "agent-b", id: "m2" } }),
        }),
      )
    ).status,
  ).toBe(409);
  // Idle again → the switch stages; a host 409 answers 409 and keeps it.
  value.handleRemoteEvent({
    type: "thread-state",
    threadId: "thread-1",
    status: "idle",
  });
  await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/model", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: { providerID: "agent-b", id: "m2" } }),
    }),
  );
  const failed = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "switch" }),
    }),
  );
  expect(failed.status).toBe(409);
  // The pending switch survives — the next prompt still goes through startThread.
  const again = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "switch" }),
    }),
  );
  expect(again.status).toBe(409);
  expect(starts).toHaveLength(2);
});

test("a context-file switch extracts, uploads, and orders segments", async () => {
  const starts: unknown[] = [];
  const uploads: unknown[] = [];
  const thread = { ...S.promptFixture.thread, sessionRef: { id: "sess-1" } };
  const statusB = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    kind: "agent-b",
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      models: [{ id: "m2", label: "M2" }],
    },
  };
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [S.promptFixture.status, statusB], wsl: [] }),
    boundedThreadListPage: async () => ({ page: { threads: [thread] } }),
    startThread: async (payload: unknown) => starts.push(payload),
    uploadAttachment: async (payload: unknown) => {
      uploads.push(payload);
      return "upl/handoff-context.md";
    },
    callRemoteProcedure: async (name: string, payload: unknown) =>
      name === "extractContext"
        ? {
            summary: "prior turns here",
            sourceProvider: "Codex",
            contentKind: "transcript",
            sourceSessionId: "sess-1",
            extractedAt: "2026-01-02T00:00:00.000Z",
          }
        : (payload as unknown),
  });
  const { value } = S.router(client);
  // threadMentionToolsAvailable stays absent → context-file strategy.
  await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/model", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: { providerID: "agent-b", id: "m2" } }),
    }),
  );
  const response = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "keep going" }),
    }),
  );
  expect(response.status).toBe(200);
  expect(uploads.at(-1)).toMatchObject({ fileName: "handoff-context.md" });
  const start = starts.at(-1) as Record<string, unknown>;
  const instruction =
    "This task was handed off from a Codex session. The attached file is the chat history of this conversation so far.";
  expect(start.prompt).toContain(instruction);
  expect(start.prompt).toContain("keep going");
  expect(start.providerSwitch).toMatchObject({ contextStrategy: "context-file" });
  expect(start.segments).toMatchObject([
    { kind: "text" },
    { kind: "attachment", path: "upl/handoff-context.md", mimeType: "text/markdown" },
    { kind: "text", content: "\n\n" },
    { kind: "text", content: "keep going" },
  ]);
});

test("a stashed shell output survives an @file mention exactly once", async () => {
  const shells: string[] = [];
  const watches = new Map<string, (data: string) => void>();
  const sent: { prompt: string; segments?: { kind: string; content?: string; path?: string }[] }[] =
    [];
  const client = S.promptClient({
    startShell: async (input: { shellId: string }) => {
      shells.push(input.shellId);
    },
    writeTerminal: async () => {},
    closeShell: async () => {},
    boundedProjectListPage: async () => ({
      projects: [{ id: "project-1", location: { kind: "windows", path: "C:/repo" } }],
    }),
    sendThreadInput: async (input: {
      prompt: string;
      segments?: { kind: string; content?: string; path?: string }[];
    }) => {
      sent.push(input);
      return {};
    },
  });
  const { value } = S.router(client, S.bootstrap.home, () => undefined, S.bootstrap.directory, {
    watchTerminal: (id: string, onOutput: (data: string) => void) => {
      watches.set(id, onOutput);
    },
    unwatchTerminal: (id: string) => {
      watches.delete(id);
    },
  });
  const pending = value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/shell", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "ls" }),
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  watches.get(shells[0]!)?.("out\n");
  value.handleRemoteEvent({ type: "thread-exited", threadId: shells[0]! });
  await pending;
  const promptResponse = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "look @file.md",
        files: [
          {
            uri: pathToFileURL(join("C:/repo", "file.md")).href,
            mention: { start: 5, end: 13, text: "@file.md" },
          },
        ],
      }),
    }),
  );
  if (promptResponse.status !== 200)
    console.log("PROMPT STATUS", promptResponse.status, await promptResponse.text());
  const request = sent.at(-1)!;
  expect(request.prompt.startsWith("Shell output the user ran before this message:")).toBe(true);
  expect(request.prompt.split("Shell output the user ran").length - 1).toBe(1);
  expect(request.prompt).toContain("look");
  expect(request.segments).toContainEqual({ kind: "file", path: "file.md" });
  expect(request.segments?.[0]?.kind).toBe("text");
  expect(request.segments?.[0]?.content).toContain("Shell output the user ran");
  expect(request.segments?.map((segment) => segment.content).join("")).toContain("look");
});
test("a pending mcp toggle survives a provider switch into startThread", async () => {
  const thread = {
    id: "thread-1",
    title: "t",
    agentKind: "codex",
    projectId: "project-1",
    presentationMode: "gui",
    status: "idle",
    config: { model: "o4", browserMcp: true },
    archived: false,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  };
  const switched: { config: Record<string, unknown> }[] = [];
  const client = S.promptClient({
    boundedThreadListPage: async () => ({
      page: { threads: [thread], nextCursor: null },
      reads: {},
    }),
    agentStatuses: async () => ({
      windows: [
        {
          kind: "codex",
          installed: true,
          capabilities: { presentationMode: "gui", mcpScope: "thread" },
          authState: "authenticated",
        },
        {
          kind: "kimi",
          installed: true,
          capabilities: { presentationMode: "gui", mcpScope: "thread" },
          authState: "authenticated",
        },
      ],
      wsl: [],
    }),
    startThread: async (input: { config: Record<string, unknown> }) => {
      switched.push(input);
      return {};
    },
    callRemoteProcedure: async () => ({}),
  });
  const { value } = S.router(client);
  await value.handle(new Request("http://poracode.invalid/api/session/ses_thread-1"));
  await value.handle(
    new Request("http://poracode.invalid/api/experimental/mcp/browser/disconnect", {
      method: "POST",
    }),
  );
  // Stage the switch via the model route: a different provider's model.
  const switchPatch = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/model", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: { providerID: "kimi", id: "k2" } }),
    }),
  );
  if (switchPatch.status !== 204)
    console.log("PATCH", switchPatch.status, await switchPatch.text());
  await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "go" }),
    }),
  );
  expect(switched.at(-1)?.config.browserMcp).toBe(false);
});

test("picking a saved crew stages a switch to its lead and the next prompt carries the crew", async () => {
  const starts: unknown[] = [];
  const claude = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    kind: "claude",
    label: "Claude Code",
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      mcpScope: { terminal: "launch", gui: "always" },
      models: [{ id: "opus", label: "Opus" }],
    },
  };
  const crew = {
    id: "crew-ship",
    name: "Ship crew",
    lead: { agentKind: "claude", model: "opus" },
    roles: [{ id: "builder", label: "Builder", selection: { agentKind: "claude", model: "opus" } }],
    policy: "crew-only",
  };
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [S.promptFixture.status, claude], wsl: [] }),
    settings: async () => ({ agentSettings: {}, crews: [crew] }),
    sendThreadInput: async () => ({}),
    startThread: async (payload: unknown) => starts.push(payload),
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  const pick = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/model", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: { providerID: "poracode", id: "crew-ship" } }),
    }),
  );
  expect(pick.status).toBe(204);
  const prompt = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // The TUI selection stays on the Poracode crew entry — the prompt body
      // carries it like the vendored client does.
      body: JSON.stringify({
        text: "delegate this",
        model: { providerID: "poracode", id: "crew-ship" },
      }),
    }),
  );
  expect(prompt.status).toBe(200);
  expect(starts.at(-1)).toMatchObject({
    agentKind: "claude",
    config: { model: "opus", crew: { version: 1, crewId: "crew-ship", policy: "crew-only" } },
  });
});

test("crew edits ride the next prompt and removing the crew keeps the lead", async () => {
  const sends: Array<{ config?: Record<string, unknown> }> = [];
  const codex = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      mcpScope: { gui: "launch" },
    },
  };
  const crew = {
    id: "crew-ship",
    name: "Ship crew",
    lead: { agentKind: "codex", model: "m1" },
    roles: [{ id: "builder", label: "Builder", selection: { agentKind: "codex", model: "m1" } }],
    policy: "crew-only",
  };
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [codex], wsl: [] }),
    settings: async () => ({ agentSettings: {}, crews: [crew] }),
    sendThreadInput: async (payload: { config?: Record<string, unknown> }) => {
      sends.push(payload);
      return {};
    },
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  const request = (path: string, body: unknown) =>
    value.handle(
      new Request(`http://poracode.invalid/api/session/ses_thread-1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const crewModel = { providerID: "poracode", id: "crew-ship" };
  expect((await request("model", { model: crewModel })).status).toBe(204);
  const state = await value.crewState("ses_thread-1");
  expect(state.binding).toMatchObject({ crewId: "crew-ship", policy: "crew-only" });
  expect(
    await value.updateCrew("ses_thread-1", {
      ...state.binding!,
      policy: "crew-first",
      roles: [{ ...state.binding!.roles[0]!, parallel: 2 }],
    }),
  ).toEqual({ ok: true });
  expect((await request("prompt", { text: "go", model: crewModel })).status).toBe(200);
  expect(sends.at(-1)?.config).toMatchObject({
    model: "m1",
    crew: { crewId: "crew-ship", policy: "crew-first", roles: [{ id: "builder", parallel: 2 }] },
  });
  expect(await value.updateCrew("ses_thread-1", null)).toEqual({ ok: true });
  // After removal the TUI selects the lead's ordinary model — the prompt
  // carries it and clears the crew.
  expect(
    (
      await request("prompt", {
        text: "solo",
        model: { providerID: "codex", id: "m1" },
      })
    ).status,
  ).toBe(200);
  expect(sends.at(-1)?.config).toMatchObject({ model: "m1", crew: null });
});

test("an ordinary-model prompt on a crew thread clears the crew", async () => {
  const sends: Array<{ config?: Record<string, unknown> }> = [];
  const codex = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      mcpScope: { gui: "launch" },
    },
  };
  const crew = {
    id: "crew-ship",
    name: "Ship crew",
    lead: { agentKind: "codex", model: "m1" },
    roles: [{ id: "builder", label: "Builder", selection: { agentKind: "codex", model: "m1" } }],
    policy: "crew-only",
  };
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [codex], wsl: [] }),
    settings: async () => ({ agentSettings: {}, crews: [crew] }),
    sendThreadInput: async (payload: { config?: Record<string, unknown> }) => {
      sends.push(payload);
      return {};
    },
  });
  const { value } = S.router(client);
  const request = (path: string, body: unknown) =>
    value.handle(
      new Request(`http://poracode.invalid/api/session/ses_thread-1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  expect(
    (await request("model", { model: { providerID: "poracode", id: "crew-ship" } })).status,
  ).toBe(204);
  expect(
    (
      await request("prompt", {
        text: "solo",
        model: { providerID: "codex", id: "m1" },
      })
    ).status,
  ).toBe(200);
  expect(sends.at(-1)?.config).toMatchObject({ model: "m1", crew: null });
});

test("a new-crew prompt carries the session binding and the current lead", async () => {
  const starts: Array<{ config?: Record<string, unknown> }> = [];
  const codex = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      mcpScope: { gui: "launch" },
    },
  };
  const claude = {
    ...JSON.parse(JSON.stringify(codex)),
    kind: "claude",
    label: "Claude Code",
    capabilities: {
      ...JSON.parse(JSON.stringify(codex.capabilities)),
      models: [{ id: "opus", label: "Opus" }],
    },
  };
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [codex, claude], wsl: [] }),
    startThread: async (payload: { config?: Record<string, unknown> }) => {
      starts.push(payload);
      return {};
    },
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  expect(await value.startNewCrew("ses_thread-1")).toEqual({ ok: true });
  expect(await value.setCrewLead("ses_thread-1", { agentKind: "claude", model: "opus" })).toEqual({
    ok: true,
  });
  const prompt = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "go",
        model: { providerID: "poracode", id: "new-crew" },
      }),
    }),
  );
  expect(prompt.status).toBe(200);
  expect(starts.at(-1)).toMatchObject({
    agentKind: "claude",
    config: {
      model: "opus",
      crew: {
        version: 1,
        policy: "crew-only",
        roles: [{ id: "sidekick", label: "Sidekick" }],
      },
    },
  });
});

test("a remote crew binding survives a cold-cache new-crew and saved-id prompt", async () => {
  const sends: Array<{ config?: Record<string, unknown> }> = [];
  const claude = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    kind: "claude",
    label: "Claude Code",
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      mcpScope: { gui: "launch" },
      models: [{ id: "opus", label: "Opus" }],
    },
  };
  const remoteCrew = {
    version: 1,
    crewId: "crew-ship",
    name: "Ship crew",
    policy: "crew-first",
    roles: [{ id: "builder", label: "Builder", selection: { agentKind: "claude", model: "opus" } }],
  };
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [claude], wsl: [] }),
    boundedThreadListPage: async () => ({
      page: {
        threads: [
          {
            ...S.promptFixture.thread,
            agentKind: "claude",
            config: { model: "opus", crew: remoteCrew },
          },
        ],
      },
    }),
    sendThreadInput: async (payload: { config?: Record<string, unknown> }) => {
      sends.push(payload);
      return {};
    },
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  for (const picked of ["new-crew", "crew-ship"]) {
    const prompt = await value.handle(
      new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: "go",
          model: { providerID: "poracode", id: picked },
        }),
      }),
    );
    expect(prompt.status).toBe(200);
  }
  for (const sent of sends.slice(-2))
    expect(sent.config?.crew).toMatchObject({
      crewId: "crew-ship",
      policy: "crew-first",
      roles: [{ id: "builder", label: "Builder" }],
    });
});

test("the selection route keeps the crew on a poracode/new-crew pick", async () => {
  const codex = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      mcpScope: { gui: "launch" },
    },
  };
  const crew = {
    id: "crew-ship",
    name: "Ship crew",
    lead: { agentKind: "codex", model: "m1" },
    roles: [{ id: "builder", label: "Builder", selection: { agentKind: "codex", model: "m1" } }],
    policy: "crew-only",
  };
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [codex], wsl: [] }),
    settings: async () => ({ agentSettings: {}, crews: [crew] }),
  });
  const { value } = S.router(client);
  const request = (body: unknown) =>
    value.handle(
      new Request("http://poracode.invalid/api/session/ses_thread-1/model", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  expect((await request({ model: { providerID: "poracode", id: "crew-ship" } })).status).toBe(204);
  expect((await request({ model: { providerID: "poracode", id: "new-crew" } })).status).toBe(204);
  const state = await value.crewState("ses_thread-1");
  expect(state.binding).toMatchObject({ crewId: "crew-ship", policy: "crew-only" });
});

test("a prompt without a body model keeps the crew the selection route applied", async () => {
  const starts: Array<{ config?: Record<string, unknown> }> = [];
  const client = S.promptClient({
    startThread: async (payload: { config?: Record<string, unknown> }) => {
      starts.push(payload);
      return {};
    },
    startNewThread: async (payload: { config?: Record<string, unknown> }) => {
      starts.push(payload);
      return { threadId: "thread-new" };
    },
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  expect(
    (
      await value.handle(
        new Request("http://poracode.invalid/api/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "ses_thread-new",
            model: { providerID: "poracode", id: "new-crew" },
          }),
        }),
      )
    ).status,
  ).toBe(200);
  // The vendored composer commits the selection via POST .../model, then the
  // prompt arrives with no body model — the record carries the crew.
  expect(
    (
      await value.handle(
        new Request("http://poracode.invalid/api/session/ses_thread-new/model", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: { providerID: "poracode", id: "new-crew" } }),
        }),
      )
    ).status,
  ).toBe(204);
  const prompt = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-new/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "go" }),
    }),
  );
  expect(prompt.status).toBe(200);
  expect(starts.at(-1)?.config).toMatchObject({
    model: "m1",
    crew: { version: 1, policy: "crew-only" },
  });
});

test("a prompt without a body model after an ordinary selection clears the crew", async () => {
  const sends: Array<{ config?: Record<string, unknown> }> = [];
  const client = S.promptClient({
    sendThreadInput: async (payload: { config?: Record<string, unknown> }) => {
      sends.push(payload);
      return {};
    },
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  const request = (path: string, body: unknown) =>
    value.handle(
      new Request(`http://poracode.invalid/api/session/ses_thread-1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  expect(
    (await request("model", { model: { providerID: "poracode", id: "new-crew" } })).status,
  ).toBe(204);
  expect((await value.crewState("ses_thread-1")).binding).toBeTruthy();
  // An ordinary pick clears the crew; the following prompt has no body model.
  expect((await request("model", { model: { providerID: "codex", id: "m1" } })).status).toBe(204);
  expect((await request("prompt", { text: "solo" })).status).toBe(200);
  expect(sends.at(-1)?.config).toMatchObject({ model: "m1", crew: null });
});

test("a prompt without a body model keeps an existing crew", async () => {
  const sends: Array<{ config?: Record<string, unknown> }> = [];
  const client = S.promptClient({
    sendThreadInput: async (payload: { config?: Record<string, unknown> }) => {
      sends.push(payload);
      return {};
    },
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  const request = (path: string, body: unknown) =>
    value.handle(
      new Request(`http://poracode.invalid/api/session/ses_thread-1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  expect(
    (await request("model", { model: { providerID: "poracode", id: "new-crew" } })).status,
  ).toBe(204);
  expect((await request("prompt", { text: "go" })).status).toBe(200);
  expect(sends.at(-1)?.config?.crew).toMatchObject({ version: 1, policy: "crew-only" });
});

test("a prompt without a body model after crew removal sends crew null", async () => {
  const sends: Array<{ config?: Record<string, unknown> }> = [];
  const client = S.promptClient({
    sendThreadInput: async (payload: { config?: Record<string, unknown> }) => {
      sends.push(payload);
      return {};
    },
    callRemoteProcedure: async () => null,
  });
  const { value } = S.router(client);
  const request = (path: string, body: unknown) =>
    value.handle(
      new Request(`http://poracode.invalid/api/session/ses_thread-1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  expect(
    (await request("model", { model: { providerID: "poracode", id: "new-crew" } })).status,
  ).toBe(204);
  expect(await value.updateCrew("ses_thread-1", null)).toEqual({ ok: true });
  expect((await request("prompt", { text: "solo" })).status).toBe(200);
  expect(sends.at(-1)?.config).toMatchObject({ model: "m1", crew: null });
});

test("a provider switch proceeds without a summary when context extraction fails", async () => {
  const starts: unknown[] = [];
  const uploads: unknown[] = [];
  const thread = {
    ...JSON.parse(JSON.stringify(S.promptFixture.thread)),
    sessionRef: "sess-1",
  };
  const statusB = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    kind: "agent-b",
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      models: [{ id: "m2", label: "M2" }],
    },
  };
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [S.promptFixture.status, statusB], wsl: [] }),
    boundedThreadListPage: async () => ({ page: { threads: [thread] } }),
    startThread: async (payload: unknown) => starts.push(payload),
    uploadAttachment: async (payload: unknown) => {
      uploads.push(payload);
      return "upl/handoff-context.md";
    },
    callRemoteProcedure: async (name: string, payload: unknown) => {
      if (name === "extractContext") throw new Error("Internal server error");
      return payload as unknown;
    },
  });
  const { value } = S.router(client);
  // threadMentionToolsAvailable stays absent → context-file strategy.
  await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/model", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: { providerID: "agent-b", id: "m2" } }),
    }),
  );
  const response = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "keep going" }),
    }),
  );
  expect(response.status).toBe(200);
  expect(uploads).toHaveLength(0);
  const start = starts.at(-1) as Record<string, unknown>;
  expect(start.prompt).toBe("keep going");
  expect(start.providerSwitch).toMatchObject({
    fromAgentKind: "codex",
    contextStrategy: "context-file",
  });
});

test("preserves remote thread effort on follow-up prompts unless switching models", async () => {
  const sends: { config: Record<string, unknown> }[] = [];
  const status = {
    ...JSON.parse(JSON.stringify(S.promptFixture.status)),
    capabilities: {
      ...JSON.parse(JSON.stringify(S.promptFixture.status.capabilities)),
      fastModels: ["m1"],
      defaultEffort: "medium",
      modelDefaultEfforts: { m1: "medium", m2: "low" },
      modelEfforts: { m1: ["low", "medium", "high"], m2: ["low", "high"] },
      models: [
        { id: "m1", label: "M1" },
        { id: "m2", label: "M2" },
      ],
    },
  };
  const thread = {
    ...JSON.parse(JSON.stringify(S.promptFixture.thread)),
    config: { model: "m1", effort: "high" },
  };
  const client = S.promptClient({
    agentStatuses: async () => ({ windows: [status], wsl: [] }),
    boundedThreadListPage: async () => ({ page: { threads: [thread] } }),
    sendThreadInput: async (payload: unknown) => {
      sends.push(payload as { config: Record<string, unknown> });
      return {};
    },
  });
  const { value } = S.router(client);
  const post = (path: string, body: unknown) =>
    value.handle(
      new Request(`http://poracode.invalid/api/session/ses_thread-1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  // Cold session follow-up keeps the persisted remote effort ("high"), not model default ("medium").
  expect((await post("prompt", { text: "cold follow-up" })).status).toBe(200);
  expect(sends.at(-1)?.config.effort).toBe("high");

  // Updating another option keeps the persisted effort as well.
  expect(await value.setSessionOptions("ses_thread-1", { fast: true })).toEqual({ ok: true });
  expect((await post("prompt", { text: "after option change" })).status).toBe(200);
  expect(sends.at(-1)?.config.effort).toBe("high");

  // Switching models without an explicit effort applies the new model's default effort.
  expect((await post("model", { model: { providerID: "codex", id: "m2" } })).status).toBe(204);
  expect((await post("prompt", { text: "switched model" })).status).toBe(200);
  expect(sends.at(-1)?.config).toMatchObject({ model: "m2", effort: "low" });
});

test("uses the checkout's exact WSL status instead of native or a neighboring distro", async () => {
  const wslProject = (distro: string, id: string) =>
    remoteProjectSchema.parse({
      ...S.forkProject(),
      id,
      location: {
        kind: "wsl",
        distro,
        linuxPath: "/home/repo",
        uncPath: `//wsl.localhost/${distro}/home/repo`,
      },
    });
  const ubuntu = wslProject("Ubuntu", "project-1");
  const debian = wslProject("Debian", "project-2");
  const makeStatus = (name: string, distro?: string) => {
    const capabilities = {
      ...S.promptFixture.status.capabilities,
      models: [{ id: name, label: name }],
    };
    return agentStatusSchema.parse({
      ...S.promptFixture.status,
      kind: "grok:work",
      label: "Work",
      ...(distro ? { envKind: "wsl", envDistro: distro } : { envKind: "windows" }),
      runtimeVariants: {
        sdk: {
          presentationMode: "gui",
          installed: true,
          authState: "authenticated",
          authUsesProviderLogin: false,
          capabilities,
        },
        acp: {
          presentationMode: "gui",
          installed: true,
          authState: "missing",
          authUsesProviderLogin: true,
          capabilities,
        },
      },
    });
  };
  const starts: Parameters<RemoteDesktopClient["startNewThread"]>[0][] = [];
  const client = {
    boundedProjectListPage: async () => ({ projects: [ubuntu, debian] }),
    boundedThreadListPage: async () => ({ page: { threads: [] } }),
    agentStatuses: async () => ({
      windows: [makeStatus("native")],
      wsl: [makeStatus("ubuntu", "Ubuntu"), makeStatus("old-debian", "Debian")],
    }),
    callRemoteProcedure: async () => ({ directoryPath: "", entries: [] }),
    startNewThread: async (start: Parameters<RemoteDesktopClient["startNewThread"]>[0]) => {
      starts.push(start);
      return { threadId: start.threadId };
    },
  } as unknown as RemoteDesktopClient;
  if (ubuntu.location.kind !== "wsl" || debian.location.kind !== "wsl")
    throw new Error("Expected WSL fixtures");
  const { value } = S.router(client, S.bootstrap.home, undefined, ubuntu.location.uncPath);
  const post = (path: string, data: unknown) =>
    value.handle(
      new Request(`http://poracode.invalid${path}`, {
        method: "POST",
        body: JSON.stringify(data),
      }),
    );
  // Load both distros, then update just one through the real event path.
  await value.offeredProviders();
  value.handleRemoteEvent({ type: "agent-status-updated", status: makeStatus("debian", "Debian") });
  for (const [directory, model] of [
    [ubuntu.location.uncPath, "ubuntu"],
    [debian.location.uncPath, "debian"],
  ] as const) {
    const id = `ses_${model}`;
    expect(
      (
        await post("/api/session", {
          id,
          location: { directory },
          model: { providerID: "grok:work", id: `poracode-runtime:sdk:${model}` },
        })
      ).status,
    ).toBe(200);
    expect((await post(`/api/session/${id}/prompt`, { text: "Use my distro model" })).status).toBe(
      200,
    );
  }
  expect(
    starts.map(({ projectId, config }) => ({
      projectId,
      model: config.model,
      runtimeVariant: config.runtimeVariant,
    })),
  ).toEqual([
    { projectId: ubuntu.id, model: "ubuntu", runtimeVariant: "sdk" },
    { projectId: debian.id, model: "debian", runtimeVariant: "sdk" },
  ]);
});
