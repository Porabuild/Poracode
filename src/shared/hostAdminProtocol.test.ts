import { ZodError } from "zod";
import { describe, expect, it } from "vitest";
import {
  hostAdminCommandSchema,
  hostAdminRequest,
  hostAdminRequestSchema,
  hostAdminV1RequestSchema,
  hostAdminV1ResultSchema,
  hostAdminResultSchema,
  hostAdminV2CommandSchema,
  hostAdminV3CommandSchema,
  hostAdminV4CommandSchema,
  hostAdminV5CommandSchema,
  hostAdminV6CommandSchema,
  hostAdminV7CommandSchema,
  hostAdminMcpChangeResultSchema,
  hostAdminMcpDefinitionSchema,
  hostAdminMcpDefinitionResultSchema,
  hostAdminMcpInventorySchema,
  hostAdminV8CommandSchema,
  hostAdminSessionListSchema,
  hostAdminSessionStopSchema,
  hostAdminSessionUpdateSchema,
  hostAdminV9CommandSchema,
  hostAdminMcpCreationCheckSchema,
  hostAdminV10CommandSchema,
  hostAdminV11CommandSchema,
  hostAdminPluginAccountsSchema,
} from "./hostAdminProtocol";

const projectedIssues = (error: ZodError | undefined) =>
  error?.issues.map((issue) => ({
    code: issue.code,
    path: issue.path,
    discriminator: issue.code === "invalid_union" ? issue.discriminator : undefined,
    keys: issue.code === "unrecognized_keys" ? issue.keys : undefined,
  }));

const unsupportedActionIssues = [
  { code: "invalid_union", path: ["command", "action"], discriminator: "action" },
];

describe("hostAdminRequest", () => {
  describe("negotiates exact request custody under admin23 and retains closed admin22", () => {
    it("accepts command", () => {
      const command = {
        action: "run-interactive-prepare" as const,
        command: {
          action: "run-prepare" as const,
          projectId: "project",
          agentKind: "neutral",
          model: "model",
          prompt: "Review",
        },
      };
      expect(hostAdminRequest(command)).toEqual({ adminVersion: 23, command });
    });

    it("accepts readCommand", () => {
      const readCommand = {
        action: "run-request-read" as const,
        runId: "187b821c-8453-4b8f-afd3-f5538851dabb",
      };
      expect(hostAdminRequest(readCommand)).toEqual({ adminVersion: 23, command: readCommand });
    });
  });

  describe("opts tool streams into admin24 while keeping v23 run requests closed and valid", () => {
    it("accepts optedIn", () => {
      const prepare = {
        action: "run-prepare" as const,
        projectId: "project",
        agentKind: "neutral",
        model: "model",
        prompt: "Inspect",
      };
      const optedIn = { action: "run-tool-events-prepare" as const, command: prepare };
      expect(hostAdminRequest(optedIn)).toEqual({ adminVersion: 24, command: optedIn });
    });

    it("accepts prepare", () => {
      const prepare = {
        action: "run-prepare" as const,
        projectId: "project",
        agentKind: "neutral",
        model: "model",
        prompt: "Inspect",
      };
      expect(hostAdminRequest(prepare)).toEqual({ adminVersion: 15, command: prepare });
    });
  });

  describe.each([
    {
      action: "run-files-prepare",
      projectId: "project",
      agentKind: "neutral",
      model: "model",
      prompt: "Review",
      files: ["/owned/file.txt"],
    },
    {
      action: "run-resume-files-prepare",
      threadId: "thread",
      prompt: "Review",
      files: ["/owned/file.txt"],
    },
    {
      action: "run-directory-files-prepare",
      directory: "/owned/repo",
      agentKind: "neutral",
      model: "model",
      prompt: "Review",
      files: ["/owned/file.txt"],
    },
  ] as const)("requires closed v21 before file custody: %j", (command) => {
    it("accepts input", () => {
      const input = { ...command, files: [...command.files] };
      expect(hostAdminRequest(input)).toEqual({ adminVersion: 21, command });
    });
  });

  describe.each([
    { action: "run-directory-options", directory: "/owned/repo", agentKind: "neutral" },
    {
      action: "run-directory-prepare",
      directory: "/owned/repo",
      agentKind: "neutral",
      model: "model",
      prompt: "Explain",
    },
  ] as const)("requires closed v20 before directory registration: %j", (command) => {
    it("accepts command", () => {
      expect(hostAdminRequest(command)).toEqual({ adminVersion: 20, command });
    });

    it("accepts readCommand", () => {
      const readCommand = {
        action: "run-read" as const,
        runId: "187b821c-8453-4b8f-afd3-f5538851dabb",
        cursor: 0,
      };
      expect(hostAdminRequest(readCommand)).toEqual({ adminVersion: 15, command: readCommand });
    });
  });

  describe("requires v2 before a new action can reach an owner", () => {
    it("accepts request", () => {
      const command = { action: "providers-remove", instanceId: "work" } as const;
      const request = hostAdminRequest(command);
      expect(request).toEqual({ adminVersion: 2, command });
    });
  });

  describe.each([
    { kind: "rename", title: "New title" },
    { kind: "archive" },
    { kind: "unarchive" },
    { kind: "done" },
    { kind: "reopen" },
  ] as const)("isolates session metadata changes in closed v18 (%j)", (change) => {
    it("accepts command", () => {
      const command = { action: "sessions-update", threadId: "thread", change } as const;
      expect(hostAdminRequest(command)).toEqual({ adminVersion: 18, command });
    });
  });

  describe("isolates passive inventory in closed v17 and preserves earlier version echoes", () => {
    it("accepts command", () => {
      const command = {
        action: "providers-inventory",
        refresh: false,
        wslDistro: "Ubuntu",
      } as const;
      expect(hostAdminRequest(command)).toEqual({ adminVersion: 17, command });
    });
  });

  describe("requires distinct closed v12 for catalog writes and retains prior version echoes", () => {
    it("accepts command", () => {
      const command = {
        action: "package-install",
        catalogId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
        entryName: "notes",
        reviewDigest: "ab".repeat(32),
      } as const;
      expect(hostAdminRequest(command)).toEqual({ adminVersion: 12, command });
    });

    it('accepts { action: "plugins-list" }', () => {
      expect(hostAdminRequest({ action: "plugins-list" })).toEqual({
        adminVersion: 4,
        command: { action: "plugins-list" },
      });
    });

    it('accepts { action: "plugin-accounts-list", pluginName: "notes" }', () => {
      expect(hostAdminRequest({ action: "plugin-accounts-list", pluginName: "notes" })).toEqual({
        adminVersion: 10,
        command: { action: "plugin-accounts-list", pluginName: "notes" },
      });
    });
  });

  describe.each([
    { action: "sessions-export-start", threadId: "thread" },
    {
      action: "sessions-export-read",
      threadId: "thread",
      exportId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      offset: 0,
    },
    {
      action: "sessions-export-cancel",
      threadId: "thread",
      exportId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
    },
  ] as const)("requires closed local v13 for snapshot export (%j)", (command) => {
    it("accepts command", () => {
      expect(hostAdminRequest(command)).toEqual({ adminVersion: 13, command });
    });
  });

  describe.each([
    {
      action: "mcp-auth-start",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      serverId: "tools",
      expectedServerRevision: "ab".repeat(32),
    },
    {
      action: "mcp-auth-wait",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      serverId: "tools",
      expectedServerRevision: "ab".repeat(32),
    },
    {
      action: "plugin-account-start",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      pluginName: "fixture",
      serverName: "tools",
      label: "Work",
    },
    {
      action: "plugin-account-wait",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      pluginName: "fixture",
      serverName: "tools",
      accountId: "a41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
    },
    { action: "integration-auth-cancel", operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d" },
  ] as const)("requires closed local v11 for controlled login (%j)", (command) => {
    it("accepts command", () => {
      expect(hostAdminRequest(command)).toEqual({ adminVersion: 11, command });
    });
  });

  describe.each([
    { action: "plugin-accounts-list", pluginName: "fixture" },
    {
      action: "plugin-account-select",
      pluginName: "fixture",
      serverName: "tools",
      accountId: "a41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
    },
    {
      action: "plugin-account-logout",
      pluginName: "fixture",
      serverName: "tools",
      accountId: "a41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
    },
    { action: "mcp-auth-status", serverId: "tools" },
    { action: "mcp-auth-logout", serverId: "tools", expectedServerRevision: "ab".repeat(32) },
  ] as const)("keeps integration accounts in closed local v10 (%j)", (command) => {
    it("accepts command", () => {
      expect(hostAdminRequest(command)).toEqual({ adminVersion: 10, command });
    });
  });

  describe("requires closed v9 for transport-free MCP creation checks while legacy writes stay v7", () => {
    it("accepts command", () => {
      const command = {
        action: "mcp-check-add",
        serverId: "exact-id",
        name: "fixture-server",
      } as const;
      expect(hostAdminRequest(command)).toEqual({ adminVersion: 9, command });
    });

    it("accepts legacyWrite", () => {
      const command = {
        action: "mcp-check-add",
        serverId: "exact-id",
        name: "fixture-server",
      } as const;
      const legacyWrite = {
        action: "mcp-add" as const,
        server: hostAdminMcpDefinitionSchema.parse({
          id: command.serverId,
          name: command.name,
          transport: { type: "stdio", command: "fixture" },
        }),
      };
      expect(hostAdminRequest(legacyWrite)).toEqual({ adminVersion: 7, command: legacyWrite });
    });
  });

  describe.each([
    { action: "sessions-list", limit: 50 },
    { action: "sessions-inspect", threadId: "thread-fixture" },
    { action: "sessions-stop", threadId: "thread-fixture" },
  ] as const)("keeps session administration in closed inner v8 (%j)", (command) => {
    it("accepts command", () => {
      expect(hostAdminRequest(command)).toEqual({ adminVersion: 8, command });
    });
  });

  describe.each([
    { action: "providers-prepare-configuration", instanceId: "work" },
    {
      action: "providers-configure-checked",
      instanceId: "work",
      expectedProfileRevision: "ab".repeat(32),
      environment: { KEY: "synthetic-secret" },
    },
  ] as const)("requires closed v3 for guarded profile configuration (%j)", (command) => {
    it("accepts request", () => {
      const request = hostAdminRequest(command);
      expect(request).toEqual({ adminVersion: 3, command });
    });
  });

  describe.each([
    { action: "plugins-list" },
    { action: "plugins-refresh" },
    { action: "mcp-list" },
    { action: "mcp-inspect", serverId: "exact-id" },
  ] as const)("requires closed v4 before any integration inventory operation (%j)", (command) => {
    it("accepts request", () => {
      const request = hostAdminRequest(command);
      expect(request).toEqual({ adminVersion: 4, command });
    });
  });

  describe.each([
    { action: "providers-drivers" },
    {
      action: "providers-check-add",
      profile: { id: "work", driver: "fixture", displayName: "Work" },
      environmentNames: ["KEY"],
    },
  ] as const)("requires closed v5 for profile onboarding (%j)", (command) => {
    it("accepts parsed", () => {
      const parsed = hostAdminV5CommandSchema.parse(command);
      expect(hostAdminRequest(parsed)).toEqual({ adminVersion: 5, command });
    });
  });

  describe.each([
    { action: "mcp-set-enabled", serverId: "exact-id", enabled: false },
    { action: "mcp-remove", serverId: "exact-id" },
  ] as const)("requires closed v6 for saved MCP changes (%j)", (command) => {
    it("accepts command", () => {
      expect(hostAdminRequest(command)).toEqual({ adminVersion: 6, command });
    });
  });
});

describe("hostAdminRequestSchema", () => {
  describe("negotiates exact request custody under admin23 and retains closed admin22", () => {
    it("accepts { adminVersion: 22, command }", () => {
      const command = {
        action: "run-interactive-prepare" as const,
        command: {
          action: "run-prepare" as const,
          projectId: "project",
          agentKind: "neutral",
          model: "model",
          prompt: "Review",
        },
      };
      expect(hostAdminRequestSchema.parse({ adminVersion: 22, command })).toEqual({
        adminVersion: 22,
        command,
      });
    });

    for (let adminVersion = 1; adminVersion <= 21; adminVersion++) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        const command = {
          action: "run-interactive-prepare" as const,
          command: {
            action: "run-prepare" as const,
            projectId: "project",
            agentKind: "neutral",
            model: "model",
            prompt: "Review",
          },
        };
        expect(hostAdminRequestSchema.safeParse({ adminVersion, command })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }

    it('rejects { adminVersion: 22, command: { ...command, command: { ...command.command, credentialKey: "foreign" } }, }', () => {
      const command = {
        action: "run-interactive-prepare" as const,
        command: {
          action: "run-prepare" as const,
          projectId: "project",
          agentKind: "neutral",
          model: "model",
          prompt: "Review",
        },
      };
      expect(
        hostAdminRequestSchema.safeParse({
          adminVersion: 22,
          command: { ...command, command: { ...command.command, credentialKey: "foreign" } },
        }),
      ).toEqual({ success: false, error: expect.any(ZodError) });
    });

    it("rejects { adminVersion: 24, command }", () => {
      const command = {
        action: "run-interactive-prepare" as const,
        command: {
          action: "run-prepare" as const,
          projectId: "project",
          agentKind: "neutral",
          model: "model",
          prompt: "Review",
        },
      };
      expect(hostAdminRequestSchema.safeParse({ adminVersion: 24, command })).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });

  describe("opts tool streams into admin24 while keeping v23 run requests closed and valid", () => {
    it("rejects { adminVersion: 23, command: optedIn }", () => {
      const prepare = {
        action: "run-prepare" as const,
        projectId: "project",
        agentKind: "neutral",
        model: "model",
        prompt: "Inspect",
      };
      const optedIn = { action: "run-tool-events-prepare" as const, command: prepare };
      expect(hostAdminRequestSchema.safeParse({ adminVersion: 23, command: optedIn })).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });

    it('accepts { adminVersion: 23, command: { action: "run-interactive-prepare", command: prepare, }, }', () => {
      const prepare = {
        action: "run-prepare" as const,
        projectId: "project",
        agentKind: "neutral",
        model: "model",
        prompt: "Inspect",
      };
      expect(
        hostAdminRequestSchema.parse({
          adminVersion: 23,
          command: {
            action: "run-interactive-prepare",
            command: prepare,
          },
        }),
      ).toEqual({
        adminVersion: 23,
        command: {
          action: "run-interactive-prepare",
          command: prepare,
        },
      });
    });
  });

  describe.each([
    {
      action: "run-files-prepare",
      projectId: "project",
      agentKind: "neutral",
      model: "model",
      prompt: "Review",
      files: ["/owned/file.txt"],
    },
    {
      action: "run-resume-files-prepare",
      threadId: "thread",
      prompt: "Review",
      files: ["/owned/file.txt"],
    },
    {
      action: "run-directory-files-prepare",
      directory: "/owned/repo",
      agentKind: "neutral",
      model: "model",
      prompt: "Review",
      files: ["/owned/file.txt"],
    },
  ] as const)("requires closed v21 before file custody: %j", (command) => {
    it("accepts hostAdminRequest(input)", () => {
      const input = { ...command, files: [...command.files] };
      expect(hostAdminRequestSchema.parse(hostAdminRequest(input))).toEqual({
        adminVersion: 21,
        command,
      });
    });

    for (let adminVersion = 1; adminVersion <= 20; adminVersion++) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        expect(hostAdminRequestSchema.safeParse({ adminVersion, command })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }

    for (const extra of [
      { files: [] },
      { files: Array(17).fill("/owned/file.txt") },
      { files: [""] },
      { files: [{ path: "/owned/file.txt", data: "bytes" }] },
      { credentialKey: "foreign" },
      { data: "bytes" },
    ]) {
      it(
        "rejects { adminVersion: 21, command: { ...command, ...extra } } — " +
          JSON.stringify([extra]),
        () => {
          expect(
            hostAdminRequestSchema.safeParse({
              adminVersion: 21,
              command: { ...command, ...extra },
            }),
          ).toEqual({ success: false, error: expect.any(ZodError) });
        },
      );
    }
  });

  describe.each([
    { action: "run-directory-options", directory: "/owned/repo", agentKind: "neutral" },
    {
      action: "run-directory-prepare",
      directory: "/owned/repo",
      agentKind: "neutral",
      model: "model",
      prompt: "Explain",
    },
  ] as const)("requires closed v20 before directory registration: %j", (command) => {
    for (let adminVersion = 1; adminVersion <= 19; adminVersion++) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        expect(hostAdminRequestSchema.safeParse({ adminVersion, command })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }

    it("rejects { adminVersion: 21, command }", () => {
      expect(hostAdminRequestSchema.safeParse({ adminVersion: 21, command })).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });

    for (const extra of [
      { projectId: "other" },
      { wslDistro: "Selected" },
      { credentialKey: "private" },
      { signal: {} },
      { account: "foreign" },
    ]) {
      it(
        "rejects { adminVersion: 20, command: { ...command, ...extra } } — " +
          JSON.stringify([extra]),
        () => {
          expect(
            hostAdminRequestSchema.safeParse({
              adminVersion: 20,
              command: { ...command, ...extra },
            }),
          ).toEqual({ success: false, error: expect.any(ZodError) });
        },
      );
    }
  });

  describe("requires v2 before a new action can reach an owner", () => {
    it("rejects { adminVersion: 1, command }", () => {
      const command = { action: "providers-remove", instanceId: "work" } as const;
      expect(hostAdminRequestSchema.safeParse({ adminVersion: 1, command })).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });

    it("accepts request", () => {
      const command = { action: "providers-remove", instanceId: "work" } as const;
      const request = hostAdminRequest(command);
      expect(hostAdminRequestSchema.parse(request)).toEqual(request);
    });
  });

  describe.each([0, 25, 99])("refuses unsupported admin version %s", (adminVersion) => {
    it('rejects { adminVersion, command: { action: "clients-list" } }', () => {
      expect(
        hostAdminRequestSchema.safeParse({ adminVersion, command: { action: "clients-list" } }),
      ).toEqual({ success: false, error: expect.any(ZodError) });
    });
  });

  describe.each([
    { kind: "rename", title: "New title" },
    { kind: "archive" },
    { kind: "unarchive" },
    { kind: "done" },
    { kind: "reopen" },
  ] as const)("isolates session metadata changes in closed v18 (%j)", (change) => {
    for (let adminVersion = 1; adminVersion <= 17; adminVersion++) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        const command = { action: "sessions-update", threadId: "thread", change } as const;
        const result = hostAdminRequestSchema.safeParse({ adminVersion, command });
        const expected =
          adminVersion <= 15
            ? unsupportedActionIssues
            : adminVersion === 16
              ? [
                  { code: "invalid_value", path: ["command", "action"] },
                  { code: "invalid_type", path: ["command", "command"] },
                  {
                    code: "unrecognized_keys",
                    path: ["command"],
                    keys: ["threadId", "change"],
                  },
                ]
              : [
                  { code: "invalid_value", path: ["command", "action"] },
                  { code: "invalid_type", path: ["command", "refresh"] },
                  {
                    code: "unrecognized_keys",
                    path: ["command"],
                    keys: ["threadId", "change"],
                  },
                ];
        expect(projectedIssues(result.error)).toEqual(expected);
      });
    }
  });

  describe.each([
    { kind: "delete" },
    { kind: "rename", title: " " },
    { kind: "rename", title: "a".repeat(501) },
    { kind: "archive", force: true },
    { kind: "reopen", resume: true },
  ])("refuses unsupported session metadata payloads (%j)", (change) => {
    it('rejects { adminVersion: 18, command: { action: "sessions-update", threadId: "thread", change }, }', () => {
      expect(
        hostAdminRequestSchema.safeParse({
          adminVersion: 18,
          command: { action: "sessions-update", threadId: "thread", change },
        }),
      ).toEqual({ success: false, error: expect.any(ZodError) });
    });
  });

  describe("isolates passive inventory in closed v17 and preserves earlier version echoes", () => {
    for (let adminVersion = 1; adminVersion <= 16; adminVersion++) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        const command = {
          action: "providers-inventory",
          refresh: false,
          wslDistro: "Ubuntu",
        } as const;
        expect(hostAdminRequestSchema.safeParse({ adminVersion, command })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }

    {
      const command = {
        action: "providers-inventory",
        refresh: false,
        wslDistro: "Ubuntu",
      } as const;
      for (const invalid of [
        { action: "providers-inventory" },
        { ...command, refresh: "false" },
        { ...command, wslDistro: "" },
        { ...command, runtime: "other" },
        { action: "providers-list" },
      ]) {
        it("rejects { adminVersion: 17, command: invalid } — " + JSON.stringify([invalid]), () => {
          expect(hostAdminRequestSchema.safeParse({ adminVersion: 17, command: invalid })).toEqual({
            success: false,
            error: expect.any(ZodError),
          });
        });
      }
    }
  });

  describe("requires distinct closed v12 for catalog writes and retains prior version echoes", () => {
    for (let adminVersion = 1; adminVersion <= 11; adminVersion++) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        const command = {
          action: "package-install",
          catalogId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
          entryName: "notes",
          reviewDigest: "ab".repeat(32),
        } as const;
        expect(hostAdminRequestSchema.safeParse({ adminVersion, command })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }

    for (const extra of [
      { credentialKey: "private" },
      { projectFsPath: "elsewhere" },
      { reviewDigest: "short" },
    ]) {
      it(
        "rejects { adminVersion: 12, command: { ...command, ...extra } } — " +
          JSON.stringify([extra]),
        () => {
          const command = {
            action: "package-install",
            catalogId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
            entryName: "notes",
            reviewDigest: "ab".repeat(32),
          } as const;
          expect(
            hostAdminRequestSchema.safeParse({
              adminVersion: 12,
              command: { ...command, ...extra },
            }),
          ).toEqual({ success: false, error: expect.any(ZodError) });
        },
      );
    }
  });

  describe.each([
    { action: "sessions-export-start", threadId: "thread" },
    {
      action: "sessions-export-read",
      threadId: "thread",
      exportId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      offset: 0,
    },
    {
      action: "sessions-export-cancel",
      threadId: "thread",
      exportId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
    },
  ] as const)("requires closed local v13 for snapshot export (%j)", (command) => {
    for (let adminVersion = 1; adminVersion <= 12; adminVersion++) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        const result = hostAdminRequestSchema.safeParse({ adminVersion, command });
        expect(projectedIssues(result.error)).toEqual(unsupportedActionIssues);
      });
    }

    for (const extra of [
      { output: "private-path" },
      { credentialKey: "private" },
      { signal: {} },
    ]) {
      it(
        "rejects { adminVersion: 13, command: { ...command, ...extra } } — " +
          JSON.stringify([extra]),
        () => {
          const result = hostAdminRequestSchema.safeParse({
            adminVersion: 13,
            command: { ...command, ...extra },
          });
          expect(projectedIssues(result.error)).toEqual([
            { code: "unrecognized_keys", path: ["command"], keys: Object.keys(extra) },
          ]);
        },
      );
    }

    it('rejects { adminVersion: 13, command: { action: "clients-list" } }', () => {
      const result = hostAdminRequestSchema.safeParse({
        adminVersion: 13,
        command: { action: "clients-list" },
      });
      expect(projectedIssues(result.error)).toEqual(unsupportedActionIssues);
    });
  });

  describe.each([
    {
      action: "mcp-auth-start",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      serverId: "tools",
      expectedServerRevision: "ab".repeat(32),
    },
    {
      action: "mcp-auth-wait",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      serverId: "tools",
      expectedServerRevision: "ab".repeat(32),
    },
    {
      action: "plugin-account-start",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      pluginName: "fixture",
      serverName: "tools",
      label: "Work",
    },
    {
      action: "plugin-account-wait",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      pluginName: "fixture",
      serverName: "tools",
      accountId: "a41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
    },
    { action: "integration-auth-cancel", operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d" },
  ] as const)("requires closed local v11 for controlled login (%j)", (command) => {
    for (const adminVersion of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        const result = hostAdminRequestSchema.safeParse({ adminVersion, command });
        expect(
          result.error?.issues.map((issue) => ({
            code: issue.code,
            path: issue.path,
            discriminator: issue.code === "invalid_union" ? issue.discriminator : undefined,
          })),
        ).toEqual([
          { code: "invalid_union", path: ["command", "action"], discriminator: "action" },
        ]);
      });
    }
  });

  describe.each([
    { action: "plugin-accounts-list", pluginName: "fixture" },
    {
      action: "plugin-account-select",
      pluginName: "fixture",
      serverName: "tools",
      accountId: "a41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
    },
    {
      action: "plugin-account-logout",
      pluginName: "fixture",
      serverName: "tools",
      accountId: "a41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
    },
    { action: "mcp-auth-status", serverId: "tools" },
    { action: "mcp-auth-logout", serverId: "tools", expectedServerRevision: "ab".repeat(32) },
  ] as const)("keeps integration accounts in closed local v10 (%j)", (command) => {
    for (const adminVersion of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        const result = hostAdminRequestSchema.safeParse({ adminVersion, command });
        expect(
          result.error?.issues.map((issue) => ({
            code: issue.code,
            path: issue.path,
            discriminator: issue.code === "invalid_union" ? issue.discriminator : undefined,
          })),
        ).toEqual([
          { code: "invalid_union", path: ["command", "action"], discriminator: "action" },
        ]);
      });
    }
  });

  describe("requires closed v9 for transport-free MCP creation checks while legacy writes stay v7", () => {
    for (const adminVersion of [1, 2, 3, 4, 5, 6, 7, 8]) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        const command = {
          action: "mcp-check-add",
          serverId: "exact-id",
          name: "fixture-server",
        } as const;
        expect(hostAdminRequestSchema.safeParse({ adminVersion, command })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }
  });

  describe.each([
    { action: "sessions-list", limit: 50 },
    { action: "sessions-inspect", threadId: "thread-fixture" },
    { action: "sessions-stop", threadId: "thread-fixture" },
  ] as const)("keeps session administration in closed inner v8 (%j)", (command) => {
    for (const adminVersion of [1, 2, 3, 4, 5, 6, 7]) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        expect(hostAdminRequestSchema.safeParse({ adminVersion, command })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }
  });

  describe.each([
    { action: "providers-prepare-configuration", instanceId: "work" },
    {
      action: "providers-configure-checked",
      instanceId: "work",
      expectedProfileRevision: "ab".repeat(32),
      environment: { KEY: "synthetic-secret" },
    },
  ] as const)("requires closed v3 for guarded profile configuration (%j)", (command) => {
    for (const adminVersion of [1, 2]) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        expect(hostAdminRequestSchema.safeParse({ adminVersion, command })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }

    it("accepts request", () => {
      const request = hostAdminRequest(command);
      expect(hostAdminRequestSchema.parse(request)).toEqual(request);
    });
  });

  describe("keeps v3 closed instead of treating it as an arbitrary administration envelope", () => {
    it('rejects { adminVersion: 3, command: { action: "clients-list" } }', () => {
      expect(
        hostAdminRequestSchema.safeParse({ adminVersion: 3, command: { action: "clients-list" } }),
      ).toEqual({ success: false, error: expect.any(ZodError) });
    });
  });

  describe.each([
    { action: "plugins-list" },
    { action: "plugins-refresh" },
    { action: "mcp-list" },
    { action: "mcp-inspect", serverId: "exact-id" },
  ] as const)("requires closed v4 before any integration inventory operation (%j)", (command) => {
    for (const adminVersion of [1, 2, 3]) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        expect(hostAdminRequestSchema.safeParse({ adminVersion, command })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }

    it("accepts request", () => {
      const request = hostAdminRequest(command);
      expect(hostAdminRequestSchema.parse(request)).toEqual(request);
    });
  });

  describe.each([
    { action: "mcp-inspect" },
    { action: "mcp-inspect", serverId: "" },
    { action: "mcp-list", wslDistro: "Other" },
    { action: "plugins-list", project: "/implicit" },
    { action: "plugins-install" },
    { action: "plugin-accounts" },
    { action: "clients-list" },
  ])("refuses unsupported scope, mutations or earlier-version actions in v4 (%j)", (command) => {
    it("rejects { adminVersion: 4, command }", () => {
      expect(hostAdminRequestSchema.safeParse({ adminVersion: 4, command })).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });

  describe.each([
    { action: "providers-drivers" },
    {
      action: "providers-check-add",
      profile: { id: "work", driver: "fixture", displayName: "Work" },
      environmentNames: ["KEY"],
    },
  ] as const)("requires closed v5 for profile onboarding (%j)", (command) => {
    for (const adminVersion of [1, 2, 3, 4]) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        expect(hostAdminRequestSchema.safeParse({ adminVersion, command })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }

    it("accepts hostAdminRequest(parsed)", () => {
      const parsed = hostAdminV5CommandSchema.parse(command);
      expect(hostAdminRequestSchema.parse(hostAdminRequest(parsed))).toEqual({
        adminVersion: 5,
        command,
      });
    });
  });

  describe.each([
    { action: "mcp-set-enabled", serverId: "exact-id", enabled: false },
    { action: "mcp-remove", serverId: "exact-id" },
  ] as const)("requires closed v6 for saved MCP changes (%j)", (command) => {
    for (const adminVersion of [1, 2, 3, 4, 5]) {
      it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
        expect(hostAdminRequestSchema.safeParse({ adminVersion, command })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }

    it("accepts hostAdminRequest(command)", () => {
      expect(hostAdminRequestSchema.parse(hostAdminRequest(command))).toEqual({
        adminVersion: 6,
        command,
      });
    });
  });

  describe.each([
    { action: "mcp-set-enabled", serverId: "exact-id" },
    { action: "mcp-set-enabled", serverId: "exact-id", enabled: "true" },
    { action: "mcp-remove", serverId: "" },
    { action: "mcp-remove", serverId: "exact-id", enabled: false },
    { action: "mcp-remove", serverId: "exact-id", projectId: "implicit" },
    { action: "mcp-set-enabled", serverId: "exact-id", enabled: true, wslDistro: "Other" },
    { action: "mcp-list" },
    { action: "providers-drivers" },
  ])("refuses missing values, ambiguous scopes and earlier commands in v6 (%j)", (command) => {
    it("rejects { adminVersion: 6, command }", () => {
      expect(hostAdminRequestSchema.safeParse({ adminVersion: 6, command })).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });
});

describe("hostAdminResultSchema", () => {
  describe("negotiates exact request custody under admin23 and retains closed admin22", () => {
    it("accepts { adminVersion: 22, outcome: { ok: true, data: {} } }", () => {
      expect(
        hostAdminResultSchema.parse({ adminVersion: 22, outcome: { ok: true, data: {} } }),
      ).toEqual({ adminVersion: 22, outcome: { ok: true, data: {} } });
    });

    it("accepts { adminVersion: 23, outcome: { ok: true, data: {} } }", () => {
      expect(
        hostAdminResultSchema.parse({ adminVersion: 23, outcome: { ok: true, data: {} } }),
      ).toEqual({ adminVersion: 23, outcome: { ok: true, data: {} } });
    });
  });

  describe("opts tool streams into admin24 while keeping v23 run requests closed and valid", () => {
    it("accepts { adminVersion: 24, outcome: { ok: true, data: {} } }", () => {
      expect(
        hostAdminResultSchema.parse({ adminVersion: 24, outcome: { ok: true, data: {} } }),
      ).toEqual({ adminVersion: 24, outcome: { ok: true, data: {} } });
    });
  });

  describe.each([
    {
      action: "run-files-prepare",
      projectId: "project",
      agentKind: "neutral",
      model: "model",
      prompt: "Review",
      files: ["/owned/file.txt"],
    },
  ] as const)("requires closed v21 before file custody: %j", () => {
    it("accepts { adminVersion: 21, outcome: { ok: true, data: {} } }", () => {
      expect(
        hostAdminResultSchema.parse({ adminVersion: 21, outcome: { ok: true, data: {} } }),
      ).toEqual({ adminVersion: 21, outcome: { ok: true, data: {} } });
    });
  });

  describe.each([
    { action: "run-directory-options", directory: "/owned/repo", agentKind: "neutral" },
  ] as const)("requires closed v20 before directory registration: %j", () => {
    it("accepts { adminVersion: 20, outcome: { ok: true, data: {} } }", () => {
      expect(
        hostAdminResultSchema.safeParse({ adminVersion: 20, outcome: { ok: true, data: {} } }),
      ).toEqual({ success: true, data: { adminVersion: 20, outcome: { ok: true, data: {} } } });
    });

    it("accepts { adminVersion: 24, outcome: { ok: true, data: {} } }", () => {
      expect(
        hostAdminResultSchema.safeParse({ adminVersion: 24, outcome: { ok: true, data: {} } }),
      ).toEqual({ success: true, data: { adminVersion: 24, outcome: { ok: true, data: {} } } });
    });
  });

  describe.each([0, 25, 99])("refuses unsupported admin version %s", (adminVersion) => {
    it("rejects { adminVersion, outcome: { ok: true, data: {} } }", () => {
      expect(
        hostAdminResultSchema.safeParse({ adminVersion, outcome: { ok: true, data: {} } }),
      ).toEqual({ success: false, error: expect.any(ZodError) });
    });
  });

  describe("isolates passive inventory in closed v17 and preserves earlier version echoes", () => {
    for (let adminVersion = 1; adminVersion <= 16; adminVersion++) {
      it(
        "accepts { adminVersion, outcome: { ok: true, data: {} } } — " +
          JSON.stringify([adminVersion]),
        () => {
          expect(
            hostAdminResultSchema.parse({ adminVersion, outcome: { ok: true, data: {} } }),
          ).toEqual({ adminVersion, outcome: { ok: true, data: {} } });
        },
      );
    }

    it("accepts { adminVersion: 17, outcome: { ok: true, data: {} } }", () => {
      expect(
        hostAdminResultSchema.parse({ adminVersion: 17, outcome: { ok: true, data: {} } }),
      ).toEqual({ adminVersion: 17, outcome: { ok: true, data: {} } });
    });
  });

  describe.each([{ action: "providers-prepare-configuration", instanceId: "work" }] as const)(
    "requires closed v3 for guarded profile configuration (%j)",
    () => {
      it("accepts reply", () => {
        const reply = { adminVersion: 3, outcome: { ok: true, data: { profileId: "work" } } };
        expect(hostAdminResultSchema.parse(reply)).toEqual(reply);
      });
    },
  );
});

describe("hostAdminCommandSchema", () => {
  describe("requires v2 before a new action can reach an owner", () => {
    it("rejects command", () => {
      const command = { action: "providers-remove", instanceId: "work" } as const;
      expect(hostAdminCommandSchema.safeParse(command)).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });

  describe.each([
    { action: "providers-prepare-configuration", instanceId: "work" },
    {
      action: "providers-configure-checked",
      instanceId: "work",
      expectedProfileRevision: "ab".repeat(32),
      environment: { KEY: "synthetic-secret" },
    },
  ] as const)("requires closed v3 for guarded profile configuration (%j)", (command) => {
    it("rejects command", () => {
      expect(hostAdminCommandSchema.safeParse(command)).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });
});

describe("hostAdminV1RequestSchema", () => {
  describe("requires v2 before a new action can reach an owner", () => {
    it("rejects request", () => {
      const command = { action: "providers-remove", instanceId: "work" } as const;
      const request = hostAdminRequest(command);
      expect(hostAdminV1RequestSchema.safeParse(request)).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });

  describe.each([
    { kind: "rename", title: "New title" },
    { kind: "archive" },
    { kind: "unarchive" },
    { kind: "done" },
    { kind: "reopen" },
  ] as const)("isolates session metadata changes in closed v18 (%j)", (change) => {
    it("rejects hostAdminRequest(command)", () => {
      const command = { action: "sessions-update", threadId: "thread", change } as const;
      const result = hostAdminV1RequestSchema.safeParse(hostAdminRequest(command));
      expect(projectedIssues(result.error)).toEqual([
        { code: "invalid_value", path: ["adminVersion"] },
        { code: "invalid_union", path: ["command", "action"], discriminator: "action" },
      ]);
    });
  });
});

describe("hostAdminSessionUpdateSchema", () => {
  describe.each([
    { kind: "delete" },
    { kind: "rename", title: " " },
    { kind: "rename", title: "a".repeat(501) },
    { kind: "archive", force: true },
    { kind: "reopen", resume: true },
  ])("refuses unsupported session metadata payloads (%j)", (change) => {
    it('rejects { formatVersion: 2, scope: "persisted-profile", change, }', () => {
      expect(
        hostAdminSessionUpdateSchema.safeParse({
          formatVersion: 2,
          scope: "persisted-profile",
          change,
        }),
      ).toEqual({ success: false, error: expect.any(ZodError) });
    });
  });
});

describe("hostAdminV11CommandSchema", () => {
  describe.each([
    {
      action: "mcp-auth-start",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      serverId: "tools",
      expectedServerRevision: "ab".repeat(32),
    },
    {
      action: "mcp-auth-wait",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      serverId: "tools",
      expectedServerRevision: "ab".repeat(32),
    },
    {
      action: "plugin-account-start",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      pluginName: "fixture",
      serverName: "tools",
      label: "Work",
    },
    {
      action: "plugin-account-wait",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      pluginName: "fixture",
      serverName: "tools",
      accountId: "a41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
    },
    { action: "integration-auth-cancel", operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d" },
  ] as const)("requires closed local v11 for controlled login (%j)", (command) => {
    it('rejects { ...command, credentialKey: "private" }', () => {
      const result = hostAdminV11CommandSchema.safeParse({ ...command, credentialKey: "private" });
      expect(
        result.error?.issues.map((issue) => ({
          code: issue.code,
          path: issue.path,
          keys: issue.code === "unrecognized_keys" ? issue.keys : undefined,
        })),
      ).toEqual([{ code: "unrecognized_keys", path: [], keys: ["credentialKey"] }]);
    });

    it("rejects { ...command, signal: {} }", () => {
      const result = hostAdminV11CommandSchema.safeParse({ ...command, signal: {} });
      expect(
        result.error?.issues.map((issue) => ({
          code: issue.code,
          path: issue.path,
          keys: issue.code === "unrecognized_keys" ? issue.keys : undefined,
        })),
      ).toEqual([{ code: "unrecognized_keys", path: [], keys: ["signal"] }]);
    });
  });
});

describe("hostAdminV10CommandSchema", () => {
  describe.each([
    { action: "plugin-accounts-list", pluginName: "fixture" },
    {
      action: "plugin-account-select",
      pluginName: "fixture",
      serverName: "tools",
      accountId: "a41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
    },
    {
      action: "plugin-account-logout",
      pluginName: "fixture",
      serverName: "tools",
      accountId: "a41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
    },
    { action: "mcp-auth-status", serverId: "tools" },
    { action: "mcp-auth-logout", serverId: "tools", expectedServerRevision: "ab".repeat(32) },
  ] as const)("keeps integration accounts in closed local v10 (%j)", (command) => {
    for (const extra of [
      { credentialKey: "private" },
      { url: "https://other.test/mcp" },
      { environment: {} },
    ]) {
      it("rejects { ...command, ...extra } — " + JSON.stringify([extra]), () => {
        const result = hostAdminV10CommandSchema.safeParse({ ...command, ...extra });
        expect(
          result.error?.issues.map((issue) => ({
            code: issue.code,
            path: issue.path,
            keys: issue.code === "unrecognized_keys" ? issue.keys : undefined,
          })),
        ).toEqual([{ code: "unrecognized_keys", path: [], keys: Object.keys(extra) }]);
      });
    }
  });

  describe("keeps plugin account output metadata-only and refuses future/private bodies", () => {
    it('rejects { action: "plugin-account-login", pluginName: "fixture" }', () => {
      expect(
        hostAdminV10CommandSchema.safeParse({
          action: "plugin-account-login",
          pluginName: "fixture",
        }),
      ).toEqual({ success: false, error: expect.any(ZodError) });
    });
  });
});

describe("hostAdminPluginAccountsSchema", () => {
  describe("keeps plugin account output metadata-only and refuses future/private bodies", () => {
    it("accepts metadata", () => {
      const metadata = {
        formatVersion: 1,
        scope: "plugin-service-accounts",
        pluginName: "fixture",
        operation: "list",
        accounts: [],
      };
      expect(hostAdminPluginAccountsSchema.parse(metadata)).toEqual(metadata);
    });

    for (const extra of [
      { formatVersion: 2 },
      { authorization: { status: "authorized" } },
      { token: "private" },
    ]) {
      it("rejects { ...metadata, ...extra } — " + JSON.stringify([extra]), () => {
        const metadata = {
          formatVersion: 1,
          scope: "plugin-service-accounts",
          pluginName: "fixture",
          operation: "list",
          accounts: [],
        };
        expect(hostAdminPluginAccountsSchema.safeParse({ ...metadata, ...extra })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }
  });
});

describe("hostAdminV9CommandSchema", () => {
  describe("requires closed v9 for transport-free MCP creation checks while legacy writes stay v7", () => {
    it('rejects { action: "mcp-add", server: {} }', () => {
      expect(hostAdminV9CommandSchema.safeParse({ action: "mcp-add", server: {} })).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });

    {
      const command = {
        action: "mcp-check-add",
        serverId: "exact-id",
        name: "fixture-server",
      } as const;
      for (const extra of [
        { transport: { type: "stdio", command: "private" } },
        { environment: {} },
        { credentialKey: "private" },
      ]) {
        it("rejects { ...command, ...extra } — " + JSON.stringify([extra]), () => {
          expect(hostAdminV9CommandSchema.safeParse({ ...command, ...extra })).toEqual({
            success: false,
            error: expect.any(ZodError),
          });
        });
      }
    }

    for (const name of ["poracode", "bad name", ""]) {
      it("rejects { ...command, name } — " + JSON.stringify([name]), () => {
        const command = {
          action: "mcp-check-add",
          serverId: "exact-id",
          name: "fixture-server",
        } as const;
        expect(hostAdminV9CommandSchema.safeParse({ ...command, name })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }
  });
});

describe("hostAdminMcpCreationCheckSchema", () => {
  describe("requires closed v9 for transport-free MCP creation checks while legacy writes stay v7", () => {
    it("accepts checked", () => {
      const command = {
        action: "mcp-check-add",
        serverId: "exact-id",
        name: "fixture-server",
      } as const;
      const checked = {
        formatVersion: 1,
        scope: "saved-user",
        checked: true,
        serverId: command.serverId,
        name: command.name,
      };
      expect(hostAdminMcpCreationCheckSchema.parse(checked)).toEqual(checked);
    });

    {
      const command = {
        action: "mcp-check-add",
        serverId: "exact-id",
        name: "fixture-server",
      } as const;
      const checked = {
        formatVersion: 1,
        scope: "saved-user",
        checked: true,
        serverId: command.serverId,
        name: command.name,
      };
      for (const extra of [
        { checked: false },
        { formatVersion: 2 },
        { scope: "plugin-account" },
        { secret: "private" },
      ]) {
        it("rejects { ...checked, ...extra } — " + JSON.stringify([extra]), () => {
          expect(hostAdminMcpCreationCheckSchema.safeParse({ ...checked, ...extra })).toEqual({
            success: false,
            error: expect.any(ZodError),
          });
        });
      }
    }
  });
});

describe("hostAdminV8CommandSchema", () => {
  describe.each([
    { action: "sessions-list", limit: 50 },
    { action: "sessions-inspect", threadId: "thread-fixture" },
    { action: "sessions-stop", threadId: "thread-fixture" },
  ] as const)("keeps session administration in closed inner v8 (%j)", (command) => {
    it("rejects { ...command, unknown: true }", () => {
      expect(hostAdminV8CommandSchema.safeParse({ ...command, unknown: true })).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });

  describe("bounds and defaults session reads and rejects ambiguous/future result bodies", () => {
    it('accepts { action: "sessions-list" }', () => {
      expect(hostAdminV8CommandSchema.parse({ action: "sessions-list" })).toEqual({
        action: "sessions-list",
        limit: 50,
      });
    });

    for (const limit of [0, 101, 1.5]) {
      it('rejects { action: "sessions-list", limit } — ' + JSON.stringify([limit]), () => {
        expect(hostAdminV8CommandSchema.safeParse({ action: "sessions-list", limit })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }

    it('rejects { action: "sessions-list", cursor: "" }', () => {
      expect(hostAdminV8CommandSchema.safeParse({ action: "sessions-list", cursor: "" })).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });

    it('rejects { action: "clients-list" }', () => {
      expect(hostAdminV8CommandSchema.safeParse({ action: "clients-list" })).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });
});

describe("hostAdminSessionListSchema", () => {
  describe("bounds and defaults session reads and rejects ambiguous/future result bodies", () => {
    it("accepts body", () => {
      const body = { formatVersion: 1, scope: "persisted-profile", sessions: [], nextCursor: null };
      expect(hostAdminSessionListSchema.parse(body)).toEqual(body);
    });

    for (const extra of [
      { formatVersion: 2 },
      { scope: "provider-native" },
      { credentials: "private" },
    ]) {
      it("rejects { ...body, ...extra } — " + JSON.stringify([extra]), () => {
        const body = {
          formatVersion: 1,
          scope: "persisted-profile",
          sessions: [],
          nextCursor: null,
        };
        expect(hostAdminSessionListSchema.safeParse({ ...body, ...extra })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }
  });
});

describe("hostAdminSessionStopSchema", () => {
  describe("bounds and defaults session reads and rejects ambiguous/future result bodies", () => {
    it('rejects { formatVersion: 1, scope: "persisted-profile", threadId: "thread-fixture", retired: false, }', () => {
      expect(
        hostAdminSessionStopSchema.safeParse({
          formatVersion: 1,
          scope: "persisted-profile",
          threadId: "thread-fixture",
          retired: false,
        }),
      ).toEqual({ success: false, error: expect.any(ZodError) });
    });
  });
});

describe("hostAdminV1ResultSchema", () => {
  describe.each([
    { action: "providers-prepare-configuration", instanceId: "work" },
    {
      action: "providers-configure-checked",
      instanceId: "work",
      expectedProfileRevision: "ab".repeat(32),
      environment: { KEY: "synthetic-secret" },
    },
  ] as const)("requires closed v3 for guarded profile configuration (%j)", () => {
    it("rejects reply", () => {
      const reply = { adminVersion: 3, outcome: { ok: true, data: { profileId: "work" } } };
      expect(hostAdminV1ResultSchema.safeParse(reply)).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });
});

describe("hostAdminV4CommandSchema", () => {
  describe.each([
    { action: "mcp-inspect" },
    { action: "mcp-inspect", serverId: "" },
    { action: "mcp-list", wslDistro: "Other" },
    { action: "plugins-list", project: "/implicit" },
    { action: "plugins-install" },
    { action: "plugin-accounts" },
    { action: "clients-list" },
  ])("refuses unsupported scope, mutations or earlier-version actions in v4 (%j)", (command) => {
    it("rejects command", () => {
      expect(hostAdminV4CommandSchema.safeParse(command)).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });

  describe.each([
    { action: "providers-drivers" },
    {
      action: "providers-check-add",
      profile: { id: "work", driver: "fixture", displayName: "Work" },
      environmentNames: ["KEY"],
    },
  ] as const)("requires closed v5 for profile onboarding (%j)", (command) => {
    it("rejects command", () => {
      expect(hostAdminV4CommandSchema.safeParse(command)).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });
});

describe("hostAdminV6CommandSchema", () => {
  describe.each([
    { action: "mcp-set-enabled", serverId: "exact-id" },
    { action: "mcp-set-enabled", serverId: "exact-id", enabled: "true" },
    { action: "mcp-remove", serverId: "" },
    { action: "mcp-remove", serverId: "exact-id", enabled: false },
    { action: "mcp-remove", serverId: "exact-id", projectId: "implicit" },
    { action: "mcp-set-enabled", serverId: "exact-id", enabled: true, wslDistro: "Other" },
    { action: "mcp-list" },
    { action: "providers-drivers" },
  ])("refuses missing values, ambiguous scopes and earlier commands in v6 (%j)", (command) => {
    it("rejects command", () => {
      expect(hostAdminV6CommandSchema.safeParse(command)).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });
});

describe("hostAdminMcpDefinitionResultSchema", () => {
  describe("versions definition acknowledgements independently while rejecting values and unknown fields", () => {
    it("accepts result", () => {
      const result = { formatVersion: 2, scope: "saved-user", change: "add", serverId: "exact-id" };
      expect(hostAdminMcpDefinitionResultSchema.parse(result)).toEqual(result);
    });

    for (const extra of [
      { formatVersion: 1 },
      { change: "remove" },
      { server: {} },
      { secret: "synthetic-private" },
    ]) {
      it("rejects { ...result, ...extra } — " + JSON.stringify([extra]), () => {
        const result = {
          formatVersion: 2,
          scope: "saved-user",
          change: "add",
          serverId: "exact-id",
        };
        expect(hostAdminMcpDefinitionResultSchema.safeParse({ ...result, ...extra })).toEqual({
          success: false,
          error: expect.any(ZodError),
        });
      });
    }
  });
});

describe("local administration version custody", () => {
  it("keeps existing requests and replies readable by the closed v1 peer", () => {
    const request = hostAdminRequest({ action: "clients-list" });
    expect(request).toEqual({ adminVersion: 1, command: { action: "clients-list" } });
    expect(hostAdminV1RequestSchema.parse(request)).toEqual(request);
    const reply = { adminVersion: 1, outcome: { ok: true, data: { clients: [] } } };
    expect(hostAdminV1ResultSchema.parse(hostAdminResultSchema.parse(reply))).toEqual(reply);
  });

  describe.each([
    {
      type: "stdio",
      transport: { type: "stdio", command: "fixture", env: { KEY: "synthetic-secret" } },
      expectedTransport: {
        type: "stdio" as const,
        command: "fixture",
        args: [],
        env: { KEY: "synthetic-secret" },
      },
    },
    {
      type: "http",
      transport: {
        type: "http",
        url: "https://fixture.test/deployment/mcp",
        headers: { Authorization: "synthetic-secret" },
      },
      expectedTransport: {
        type: "http" as const,
        url: "https://fixture.test/deployment/mcp",
        headers: { Authorization: "synthetic-secret" },
      },
    },
    {
      type: "sse",
      transport: {
        type: "sse",
        url: "https://fixture.test/deployment/mcp",
        headers: { Authorization: "synthetic-secret" },
      },
      expectedTransport: {
        type: "sse" as const,
        url: "https://fixture.test/deployment/mcp",
        headers: { Authorization: "synthetic-secret" },
      },
    },
  ])(
    "requires closed v7 for complete $type definitions and guarded replacement",
    ({ transport, expectedTransport }) => {
      const server = {
        id: "exact-id",
        name: "fixture",
        description: "",
        enabled: true,
        timeoutMs: 30_000,
        transport: expectedTransport,
      };
      it("parses the complete definition", () => {
        expect(
          hostAdminMcpDefinitionSchema.parse({ id: "exact-id", name: "fixture", transport }),
        ).toEqual(server);
      });
      describe.each([
        { action: "mcp-add", server },
        { action: "mcp-prepare-configuration", serverId: server.id },
        {
          action: "mcp-configure-checked",
          server,
          expectedServerRevision: "ab".repeat(32),
        },
      ] as const)("keeps $action closed below v7", (command) => {
        for (let adminVersion = 1; adminVersion <= 6; adminVersion++) {
          it("rejects { adminVersion, command } — " + JSON.stringify([adminVersion]), () => {
            const result = hostAdminRequestSchema.safeParse({ adminVersion, command });
            expect(projectedIssues(result.error)).toEqual(unsupportedActionIssues);
          });
        }
        it("stamps command at adminVersion 7", () => {
          expect(hostAdminRequest(command)).toEqual({ adminVersion: 7, command });
        });
        it("accepts the fixed adminVersion 7 envelope", () => {
          expect(hostAdminRequestSchema.parse({ adminVersion: 7, command })).toEqual({
            adminVersion: 7,
            command,
          });
        });
      });
    },
  );
});

describe("hostAdminV2CommandSchema", () => {
  it.each([
    {
      name: "a zero TTL",
      extra: { ttlMs: 0 },
      issue: { code: "too_small", path: ["ttlMs"] },
    },
    {
      name: "a TTL below one second",
      extra: { ttlMs: 999 },
      issue: { code: "too_small", path: ["ttlMs"] },
    },
    {
      name: "a TTL above one day",
      extra: { ttlMs: 86_400_001 },
      issue: { code: "too_big", path: ["ttlMs"] },
    },
    {
      name: "a fractional TTL",
      extra: { ttlMs: 1.1 },
      issue: { code: "invalid_type", path: ["ttlMs"] },
    },
    {
      name: "a blank label",
      extra: { label: " " },
      issue: { code: "too_small", path: ["label"] },
    },
    {
      name: "a label longer than 120 characters",
      extra: { label: "x".repeat(121) },
      issue: { code: "too_big", path: ["label"] },
    },
    {
      name: "an empty scope list",
      extra: { scopes: [] },
      issue: { code: "too_small", path: ["scopes"] },
    },
    {
      name: "an unknown scope",
      extra: { scopes: ["unknown:scope"] },
      issue: { code: "invalid_value", path: ["scopes", 0] },
    },
    {
      name: "duplicate scopes",
      extra: { scopes: ["session:read", "session:read"] },
      issue: { code: "custom", path: ["scopes"] },
    },
    {
      name: "a preset with explicit scopes",
      extra: { preset: "viewer", scopes: ["session:read"] },
      issue: { code: "custom", path: [] },
    },
    {
      name: "an unexpected field",
      extra: { unexpected: true },
      issue: { code: "unrecognized_keys", path: [] },
    },
  ])("refuses $name before issuance", ({ extra, issue }) => {
    expect(hostAdminV2CommandSchema.safeParse({ action: "pairings-create", ...extra })).toEqual({
      success: false,
      error: expect.objectContaining({ issues: [expect.objectContaining(issue)] }),
    });
  });
  describe("has an explicit ten-minute default and allows narrowed known scopes", () => {
    it("a pairing grant with the default TTL", () => {
      expect(hostAdminV2CommandSchema.parse({ action: "pairings-create" })).toEqual({
        action: "pairings-create",
        ttlMs: 600_000,
      });
    });

    it("a one-second grant with a trimmed label and narrowed scopes", () => {
      expect(
        hostAdminV2CommandSchema.parse({
          action: "pairings-create",
          ttlMs: 1_000,
          label: " Phone ",
          scopes: ["session:read"],
        }),
      ).toEqual({
        action: "pairings-create",
        ttlMs: 1_000,
        label: "Phone",
        scopes: ["session:read"],
      });
    });
  });

  describe.each([
    { action: "providers-prepare-configuration", instanceId: "work" },
    {
      action: "providers-configure-checked",
      instanceId: "work",
      expectedProfileRevision: "ab".repeat(32),
      environment: { KEY: "synthetic-secret" },
    },
  ] as const)("requires closed v3 for guarded profile configuration (%j)", (command) => {
    it("rejects command", () => {
      expect(hostAdminV2CommandSchema.safeParse(command)).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });

  describe.each([
    { action: "plugins-list" },
    { action: "plugins-refresh" },
    { action: "mcp-list" },
    { action: "mcp-inspect", serverId: "exact-id" },
  ] as const)("requires closed v4 before any integration inventory operation (%j)", (command) => {
    it("rejects command", () => {
      expect(hostAdminV2CommandSchema.safeParse(command)).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });
});

describe("hostAdminV3CommandSchema", () => {
  it.each(["", "ab", "G".repeat(64), "ab".repeat(33)])(
    "rejects invalid profile revisions (%s)",
    (expectedProfileRevision) => {
      expect(
        hostAdminV3CommandSchema.safeParse({
          action: "providers-configure-checked",
          instanceId: "work",
          expectedProfileRevision,
        }),
      ).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [
            expect.objectContaining({
              code: "invalid_format",
              path: ["expectedProfileRevision"],
            }),
          ],
        }),
      });
    },
  );

  describe("keeps v3 closed instead of treating it as an arbitrary administration envelope", () => {
    it('rejects { action: "providers-prepare-configuration", instanceId: "work", unexpected: true, }', () => {
      expect(
        hostAdminV3CommandSchema.safeParse({
          action: "providers-prepare-configuration",
          instanceId: "work",
          unexpected: true,
        }),
      ).toEqual({ success: false, error: expect.any(ZodError) });
    });
  });

  describe.each([
    { action: "plugins-list" },
    { action: "plugins-refresh" },
    { action: "mcp-list" },
    { action: "mcp-inspect", serverId: "exact-id" },
  ] as const)("requires closed v4 before any integration inventory operation (%j)", (command) => {
    it("rejects command", () => {
      expect(hostAdminV3CommandSchema.safeParse(command)).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });
});

describe("hostAdminMcpInventorySchema", () => {
  describe("versions printed inventory bodies separately and refuses raw configuration fields", () => {
    it("an empty saved inventory at format version 1", () => {
      expect(
        hostAdminMcpInventorySchema.parse({ formatVersion: 1, scope: "saved-user", servers: [] }),
      ).toEqual({ formatVersion: 1, scope: "saved-user", servers: [] });
    });

    it.each([
      { name: "an inventory without a version", formatVersion: undefined },
      { name: "an inventory at version zero", formatVersion: 0 },
      { name: "an inventory at version two", formatVersion: 2 },
    ])("$name", ({ formatVersion }) => {
      expect(
        hostAdminMcpInventorySchema.safeParse({
          formatVersion,
          scope: "saved-user",
          servers: [],
        }),
      ).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [expect.objectContaining({ code: "invalid_value", path: ["formatVersion"] })],
        }),
      });
    });

    it("an inventory with raw configuration", () => {
      expect(
        hostAdminMcpInventorySchema.safeParse({
          formatVersion: 1,
          scope: "saved-user",
          servers: [],
          rawConfiguration: {},
        }),
      ).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [expect.objectContaining({ code: "unrecognized_keys", path: [] })],
        }),
      });
    });
  });
});

describe("hostAdminV5CommandSchema", () => {
  it.each([
    {
      name: "an empty environment name list",
      environmentNames: [],
      issue: { code: "too_small", path: ["environmentNames"] },
    },
    {
      name: "an environment name with a hyphen",
      environmentNames: ["BAD-NAME"],
      issue: { code: "invalid_format", path: ["environmentNames", 0] },
    },
    {
      name: "duplicate environment names",
      environmentNames: ["DUP", "DUP"],
      issue: { code: "custom", path: ["environmentNames"] },
    },
    {
      name: "a prototype-polluting environment name",
      environmentNames: ["__proto__"],
      issue: { code: "custom", path: ["environmentNames"] },
    },
    {
      name: "a 201-character environment name",
      environmentNames: ["x".repeat(201)],
      issue: { code: "too_big", path: ["environmentNames", 0] },
    },
  ])("refuses $name", ({ environmentNames, issue }) => {
    expect(
      hostAdminV5CommandSchema.safeParse({
        action: "providers-check-add",
        profile: { id: "work", driver: "fixture", displayName: "Work" },
        environmentNames,
      }),
    ).toEqual({
      success: false,
      error: expect.objectContaining({ issues: [expect.objectContaining(issue)] }),
    });
  });
  describe("keeps creation checks free of environment values and v5 free of earlier actions", () => {
    it("a profile with environment values", () => {
      expect(
        hostAdminV5CommandSchema.safeParse({
          action: "providers-check-add",
          profile: {
            id: "work",
            driver: "fixture",
            displayName: "Work",
            environment: { KEY: { value: "synthetic-secret" } },
          },
          environmentNames: ["KEY"],
        }),
      ).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [expect.objectContaining({ code: "unrecognized_keys", path: ["profile"] })],
        }),
      });
    });

    it("an earlier MCP list command", () => {
      expect(hostAdminV5CommandSchema.safeParse({ action: "mcp-list" })).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [expect.objectContaining({ code: "invalid_union", path: ["action"] })],
        }),
      });
    });

    it("an earlier provider-driver command", () => {
      expect(
        hostAdminV5CommandSchema.safeParse({ action: "providers-drivers", wslDistro: "Implicit" }),
      ).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [expect.objectContaining({ code: "unrecognized_keys", path: [] })],
        }),
      });
    });
  });
});

describe("hostAdminMcpChangeResultSchema", () => {
  describe("versions saved MCP change output without accepting configuration or secret fields", () => {
    const data = {
      formatVersion: 1,
      scope: "saved-user",
      change: "set-enabled",
      serverId: "exact-id",
      enabled: false,
    };
    const removal = {
      formatVersion: 1,
      scope: "saved-user",
      change: "remove",
      serverId: "exact-id",
    };

    it("a disabled server at format version 1", () => {
      expect(hostAdminMcpChangeResultSchema.parse(data)).toEqual(data);
    });

    it.each([
      { name: "a change reply without a version", formatVersion: undefined },
      { name: "a change reply at version zero", formatVersion: 0 },
      { name: "a change reply at version two", formatVersion: 2 },
    ])("$name", ({ formatVersion }) => {
      expect(hostAdminMcpChangeResultSchema.safeParse({ ...data, formatVersion })).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [expect.objectContaining({ code: "invalid_value", path: ["formatVersion"] })],
        }),
      });
    });

    it("a change reply containing a server object", () => {
      expect(
        hostAdminMcpChangeResultSchema.safeParse({
          ...data,
          server: { transport: "synthetic-private" },
        }),
      ).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [expect.objectContaining({ code: "unrecognized_keys", path: [] })],
        }),
      });
    });

    it("a removal reply carrying an enabled flag", () => {
      expect(hostAdminMcpChangeResultSchema.safeParse({ ...data, change: "remove" })).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [expect.objectContaining({ code: "unrecognized_keys", path: [] })],
        }),
      });
    });

    it("a version 1 removal reply", () => {
      expect(hostAdminMcpChangeResultSchema.parse(removal)).toEqual(removal);
    });
  });

  describe("versions definition acknowledgements independently while rejecting values and unknown fields", () => {
    it("rejects result", () => {
      const result = { formatVersion: 2, scope: "saved-user", change: "add", serverId: "exact-id" };
      expect(hostAdminMcpChangeResultSchema.safeParse(result)).toEqual({
        success: false,
        error: expect.any(ZodError),
      });
    });
  });
});

describe("hostAdminV7CommandSchema", () => {
  it.each([
    {
      name: "an unchecked configuration edit",
      command: { action: "mcp-configure", serverId: "exact-id" },
      issue: { code: "invalid_union", path: ["action"] },
    },
    {
      name: "an empty preparation server id",
      command: { action: "mcp-prepare-configuration", serverId: "" },
      issue: { code: "too_small", path: ["serverId"] },
    },
    {
      name: "an implicit project scope",
      command: { action: "mcp-prepare-configuration", serverId: "exact-id", projectId: "implicit" },
      issue: { code: "unrecognized_keys", path: [] },
    },
    {
      name: "an internal OAuth credential key",
      command: {
        action: "mcp-add",
        server: {
          id: "exact-id",
          name: "fixture",
          transport: { type: "stdio", command: "fixture" },
          oauthCredentialKey: "private",
        },
      },
      issue: { code: "unrecognized_keys", path: ["server"] },
    },
    {
      name: "an internal transport credential key",
      command: {
        action: "mcp-add",
        server: {
          id: "exact-id",
          name: "fixture",
          transport: { type: "http", url: "https://fixture.test", credentialKey: "private" },
        },
      },
      issue: { code: "unrecognized_keys", path: ["server", "transport"] },
    },
    {
      name: "an earlier removal action",
      command: { action: "mcp-remove", serverId: "exact-id" },
      issue: { code: "invalid_union", path: ["action"] },
    },
  ])("refuses $name in v7", ({ command, issue }) => {
    expect(hostAdminV7CommandSchema.safeParse(command)).toEqual({
      success: false,
      error: expect.objectContaining({ issues: [expect.objectContaining(issue)] }),
    });
  });
  it.each(["", "ab", "G".repeat(64), "ab".repeat(33)])(
    "requires a complete revision for MCP replacement (%s)",
    (expectedServerRevision) => {
      expect(
        hostAdminV7CommandSchema.safeParse({
          action: "mcp-configure-checked",
          expectedServerRevision,
          server: {
            id: "exact-id",
            name: "fixture",
            transport: { type: "stdio", command: "fixture" },
          },
        }),
      ).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [
            expect.objectContaining({
              code: "invalid_format",
              path: ["expectedServerRevision"],
            }),
          ],
        }),
      });
    },
  );
});

describe("hostAdminMcpDefinitionSchema", () => {
  describe.each([
    {
      type: "stdio",
      transport: JSON.parse(
        '{"type":"stdio","command":"fixture","env":{"__proto__":"synthetic-secret"}}',
      ),
      safe: { type: "stdio", command: "fixture", env: { constructor: "ordinary-value" } },
      expectedTransport: {
        type: "stdio",
        command: "fixture",
        args: [],
        env: { constructor: "ordinary-value" },
      },
      issue: { code: "custom", path: ["transport", "env"] },
    },
    {
      type: "http",
      transport: JSON.parse(
        '{"type":"http","url":"https://fixture.test","headers":{"__proto__":"synthetic-secret"}}',
      ),
      safe: {
        type: "http",
        url: "https://fixture.test",
        headers: { constructor: "ordinary-value" },
      },
      expectedTransport: {
        type: "http",
        url: "https://fixture.test",
        headers: { constructor: "ordinary-value" },
      },
      issue: { code: "custom", path: ["transport", "headers"] },
    },
    {
      type: "sse",
      transport: JSON.parse(
        '{"type":"sse","url":"https://fixture.test","headers":{"__proto__":"synthetic-secret"}}',
      ),
      safe: {
        type: "sse",
        url: "https://fixture.test",
        headers: { constructor: "ordinary-value" },
      },
      expectedTransport: {
        type: "sse",
        url: "https://fixture.test",
        headers: { constructor: "ordinary-value" },
      },
      issue: { code: "custom", path: ["transport", "headers"] },
    },
  ])(
    "rejects raw prototype keys before normalizing $type value maps",
    ({ transport, safe, expectedTransport, issue }) => {
      it("a raw prototype key in a value map", () => {
        expect(
          hostAdminMcpDefinitionSchema.safeParse({ id: "exact-id", name: "fixture", transport }),
        ).toEqual({
          success: false,
          error: expect.objectContaining({ issues: [expect.objectContaining(issue)] }),
        });
      });

      it("an ordinary constructor entry in a value map", () => {
        expect(
          hostAdminMcpDefinitionSchema.parse({ id: "exact-id", name: "fixture", transport: safe }),
        ).toEqual({
          id: "exact-id",
          name: "fixture",
          description: "",
          enabled: true,
          timeoutMs: 30_000,
          transport: expectedTransport,
        });
      });
    },
  );
  it.each([
    "https://user:password@fixture.test/mcp",
    "https://fixture.test/mcp#credential",
    "file:///private",
  ])("keeps canonical MCP URL restrictions (%s)", (url) => {
    expect(
      hostAdminMcpDefinitionSchema.safeParse({
        id: "exact-id",
        name: "fixture",
        transport: { type: "http", url },
      }),
    ).toEqual({
      success: false,
      error: expect.objectContaining({
        issues: [expect.objectContaining({ code: "custom", path: ["transport", "url"] })],
      }),
    });
  });
  describe("keeps built-in names reserved and definition metadata closed", () => {
    it.each([
      {
        name: "a reserved built-in name",
        extra: { name: "poracode" },
        issue: { code: "custom", path: ["name"] },
      },
      {
        name: "an unknown definition field",
        extra: { futureField: true },
        issue: { code: "unrecognized_keys", path: [] },
      },
    ])("$name", ({ extra, issue }) => {
      expect(
        hostAdminMcpDefinitionSchema.safeParse({
          id: "exact-id",
          name: "fixture",
          transport: { type: "stdio", command: "fixture" },
          ...extra,
        }),
      ).toEqual({
        success: false,
        error: expect.objectContaining({ issues: [expect.objectContaining(issue)] }),
      });
    });
  });
});
