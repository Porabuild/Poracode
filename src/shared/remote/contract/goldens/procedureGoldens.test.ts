import { describe, expect, it } from "vitest";
import { ipcProcedureMap } from "../../../ipc/procedureMap";
import { omittedResultSchema, remoteProcedureCallEnvelopeSchema } from "../../../ipc/resultCodec";
import { REMOTE_PROCEDURE_SPECS, type RemoteProcedureName } from "../../procedures";
import { REMOTE_PROCEDURE_CONTRACTS } from "../procedures";
import { REMOTE_PROCEDURE_RESULT_FIXTURES } from "./procedureFixtures";

const PROCEDURE_NAMES = Object.keys(REMOTE_PROCEDURE_SPECS) as RemoteProcedureName[];
const OMITTED_NAMES = PROCEDURE_NAMES.filter(
  (name) => REMOTE_PROCEDURE_RESULT_FIXTURES[name] === undefined,
);
const OMITTED_SCHEMA_NAMES = PROCEDURE_NAMES.filter(
  (name) => ipcProcedureMap[name].resultSchema === omittedResultSchema,
);
const JSON_NAMES = REMOTE_PROCEDURE_CONTRACTS.filter(
  (procedure) => procedure.resultKind === "json",
).map((procedure) => procedure.name as RemoteProcedureName);
const CONTRACTS_BY_NAME = new Map(
  REMOTE_PROCEDURE_CONTRACTS.map((procedure) => [procedure.name as RemoteProcedureName, procedure]),
);
const INVALID_RESULT_CASES = [
  ["hexVoice", null],
  ["getProviderUsage", null],
  ["getAvailableWindowsShells", null],
  ["refreshProviderUsage", null],
  ["resolveLinkMetadata", null],
  ["listImportableSessions", null],
  ["getLatestAgentVersion", null],
  ["resolveAgentAccount", null],
  ["getAgentConfigDefaults", null],
  ["getNativeMcpSetup", null],
  ["applyNativeMcpSetup", null],
  ["getAgentHookPluginStatuses", {}],
  ["installAgentHookPlugin", null],
  ["uninstallAgentHookPlugin", null],
  ["manageAgentPlugins", null],
  ["manageAgentCredentials", null],
  ["manageModelProviders", null],
  ["refreshAgentStatuses", null],
  ["listAcpRegistry", null],
  ["installAcpRegistryAgent", null],
  ["removeAcpRegistryAgent", null],
  ["updateAgentBinary", null],
  ["updateAcpRegistryAgent", null],
  ["setAcpRegistryAgentAuth", null],
  ["listThreadSessionActions", null],
  ["invokeThreadSessionAction", null],
  ["getThreadFollowUpQueue", { invalid: true }],
  ["createFileCheckpoint", null],
  ["finalizeFileCheckpoint", null],
  ["listFileCheckpoints", null],
  ["subagentSubscribe", null],
  ["workflowGetRun", null],
  ["workflowAgentChat", null],
  ["controlMcpApp", null],
  ["scanSkills", null],
  ["listSkillMarketplace", null],
  ["importSkills", null],
  ["installMarketplaceSkill", null],
  ["listPlugins", null],
  ["refreshPlugins", null],
  ["pluginCatalog", null],
  ["pluginAccounts", null],
  ["discoverExternalMcpServers", null],
  ["probeMcpServer", null],
  ["getMcpOauthStatus", null],
  ["beginMcpServerOauth", null],
  ["waitMcpServerOauth", null],
  ["searchProjectFiles", null],
  ["listProjectTree", null],
  ["browseHostDirectory", null],
  ["searchProjectTree", null],
  ["readProjectFile", null],
  ["readAbsoluteFile", null],
  ["readExternalFile", null],
  ["writeProjectFile", null],
  ["writeExternalFile", null],
  ["detectSetupScript", null],
  ["getGitStatus", null],
  ["getGitDiff", null],
  ["getGitDiffBatch", null],
  ["getGitFileContent", null],
  ["gitListBranches", null],
  ["gitListWorktrees", null],
  ["gitProjectSnapshot", null],
  ["gitWorktreeStatusBatch", null],
  ["gitGetWorktreeSourceBranch", null],
  ["gitWorktreeSourceBranchBatch", null],
  ["gitGetWorktreeOwner", null],
  ["ghCheckAvailable", null],
  ["ghGetPrForBranch", { not: "nullable" }],
  ["ghPollPullRequests", null],
  ["ghListPrs", null],
  ["forgeGetRepository", null],
  ["forgeGetPrViewedFiles", null],
  ["forgeGetPrReviewGuide", null],
  ["forgeWritePrReviewGuide", null],
  ["forgeSetPrFileViewed", null],
  ["forgeGetPrForBranch", { not: "nullable" }],
  ["forgeListPrs", null],
  ["forgeListPullRequests", null],
  ["forgeGetPrChecks", null],
  ["forgeGetPrFiles", null],
  ["forgeGetPrDiff", null],
  ["forgeGetPrDetails", null],
  ["forgeGetPrReviewComments", null],
  ["forgeListPullRequestsInState", null],
  ["forgeListPrLabelCandidates", null],
  ["forgeListPrReviewerCandidates", null],
  ["forgeGetPrCommitDiff", null],
  ["ghListPullRequests", null],
  ["ghGetPrChecks", null],
  ["ghGetPrFiles", null],
  ["ghGetPrDiff", null],
  ["ghGetPrDetails", null],
  ["ghGetPrReviewComments", null],
  ["ghListAccounts", null],
  ["ghListRepos", null],
  ["ghListWorkflows", null],
  ["ghListWorkflowRuns", null],
  ["ghGetWorkflowRun", null],
  ["ghGetWorkflowDefinition", null],
  ["gitCommit", null],
  ["generateCommitMessage", null],
  ["generateTitle", null],
  ["generatePrSummary", null],
  ["gitSync", null],
  ["gitSyncRebase", null],
  ["gitSwitchBranch", null],
  ["gitAddWorktree", null],
  ["gitMergeToSource", null],
  ["gitPullFromSource", null],
  ["gitAbortMerge", null],
  ["gitFinishMerge", null],
  ["ghCreatePr", null],
  ["forgeCreatePr", null],
  ["forgePostPrComment", null],
  ["forgeGetPrStack", null],
  ["forgeLinkPrStack", null],
  ["forgeRestackPr", null],
  ["forgeMergePrStack", null],
  ["ghPostPrComment", null],
  ["startThread", null],
  ["ensureThreadRunning", null],
  ["createRevertAnchor", null],
  ["relocateProject", null],
  ["listProjectRepositories", null],
  ["updateProjectRepository", null],
  ["addProjectRepository", null],
  ["removeProjectRepository", null],
  ["createProjectFromFolders", null],
  ["listWorktreeRepositories", null],
  ["inspectWorktreeRemoval", null],
  ["createRepositoryWorktree", null],
  ["addWorktreeRepositories", null],
  ["moveThreadToRepositoryWorktree", null],
  ["restoreRepositoryBranch", null],
  ["cloneRepo", null],
  ["extractContext", null],
  ["connectThreadVoice", null],
  ["readTerminalScrollback", 1],
  ["readTerminalSize", { invalid: true }],
  ["readTerminalSnapshot", { invalid: true }],
  ["readThreadBackgroundTasks", {}],
] as const satisfies readonly (readonly [RemoteProcedureName, unknown])[];

function resultSchemaFor(name: RemoteProcedureName) {
  const schema = ipcProcedureMap[name].resultSchema;
  if (!schema) {
    throw new Error(`Missing result schema for ${name}`);
  }
  return schema;
}

describe("remote procedure result goldens", () => {
  it("matches fixture names to the sorted allowlist", () => {
    expect(Object.keys(REMOTE_PROCEDURE_RESULT_FIXTURES).sort()).toEqual(
      [...PROCEDURE_NAMES].sort(),
    );
  });

  it("counts 212 allowlisted procedures, contracts, and unique contracts", () => {
    expect({
      allowlisted: PROCEDURE_NAMES.length,
      contracts: REMOTE_PROCEDURE_CONTRACTS.length,
      uniqueContracts: CONTRACTS_BY_NAME.size,
    }).toEqual({ allowlisted: 212, contracts: 212, uniqueContracts: 212 });
  });

  it("partitions 69 omitted and 143 json result procedures by fixture and producer schema", () => {
    expect(
      OMITTED_NAMES.filter((name) => ipcProcedureMap[name].resultSchema !== omittedResultSchema),
      "fixture-omitted procedures missing the producer omitted schema",
    ).toEqual([]);
    expect(
      OMITTED_SCHEMA_NAMES.filter((name) => REMOTE_PROCEDURE_RESULT_FIXTURES[name] !== undefined),
      "producer-omitted procedures with a defined fixture",
    ).toEqual([]);
    expect({
      omittedFixtures: OMITTED_NAMES.length,
      jsonContracts: JSON_NAMES.length,
      omittedSchemas: OMITTED_SCHEMA_NAMES.length,
    }).toEqual({
      omittedFixtures: 69,
      jsonContracts: 143,
      omittedSchemas: 69,
    });
  });

  it("matches rejection table names to json names in order", () => {
    expect(INVALID_RESULT_CASES.map(([name]) => name)).toEqual(JSON_NAMES);
  });

  it.each(PROCEDURE_NAMES)("parses the producer fixture for %s", (name) => {
    const fixture = REMOTE_PROCEDURE_RESULT_FIXTURES[name];
    expect(resultSchemaFor(name).parse(fixture)).toEqual(fixture);
  });

  it.each(JSON_NAMES)(
    "parses a successful result envelope and rejects a missing result for %s",
    (name) => {
      const fixture = REMOTE_PROCEDURE_RESULT_FIXTURES[name];
      const envelope = remoteProcedureCallEnvelopeSchema(resultSchemaFor(name));
      expect(envelope.parse({ result: fixture })).toEqual({ result: fixture });
      expect(envelope.safeParse({}).success).toBe(false);
    },
  );

  it.each(INVALID_RESULT_CASES)("rejects an incompatible result shape for %s", (name, rejected) => {
    const schema = resultSchemaFor(name);
    expect(schema.safeParse(rejected).success).toBe(false);
  });
});
