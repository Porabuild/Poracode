import { describe, expect, it } from "vitest";
import { parseGitHubActionsWorkflowYaml } from "./githubWorkflowDefinition";

describe("parseGitHubActionsWorkflowYaml", () => {
  it("maps workflow_dispatch inputs to typed controls", () => {
    expect(
      parseGitHubActionsWorkflowYaml(`
name: Release
on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      version:
        description: Release version
        required: true
        type: string
      dry_run:
        description: Skip publishing
        type: boolean
        default: false
      channel:
        type: choice
        options: [nightly, stable]
        default: nightly
`),
    ).toEqual({
      dispatchable: true,
      triggers: ["push", "workflow_dispatch"],
      inputs: [
        {
          name: "version",
          description: "Release version",
          required: true,
          type: "string",
          options: [],
        },
        {
          name: "dry_run",
          description: "Skip publishing",
          required: false,
          type: "boolean",
          defaultValue: false,
          options: [],
        },
        {
          name: "channel",
          description: "",
          required: false,
          type: "choice",
          defaultValue: "nightly",
          options: ["nightly", "stable"],
        },
      ],
    });
  });

  it("workflow_dispatch as a scalar trigger", () => {
    expect(parseGitHubActionsWorkflowYaml("on: workflow_dispatch")).toEqual({
      dispatchable: true,
      triggers: ["workflow_dispatch"],
      inputs: [],
    });
  });

  it("workflow_dispatch in a trigger list", () => {
    expect(parseGitHubActionsWorkflowYaml("on: [push, workflow_dispatch]")).toEqual({
      dispatchable: true,
      triggers: ["push", "workflow_dispatch"],
      inputs: [],
    });
  });

  it("returns a non-dispatchable definition for invalid yaml roots", () => {
    expect(parseGitHubActionsWorkflowYaml("[]")).toEqual({
      dispatchable: false,
      triggers: [],
      inputs: [],
    });
  });
});
