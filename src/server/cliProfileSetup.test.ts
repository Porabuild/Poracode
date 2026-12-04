import { describe, expect, it } from "vitest";
import { validateProfileEnvironmentNames } from "./cliProfileSetup";

describe("validateProfileEnvironmentNames", () => {
  it.each([
    {
      name: "a hyphenated name",
      names: ["BAD-NAME"],
      message:
        "Use --prompt-env NAME once per unique environment name (letters, digits and underscores).",
    },
    {
      name: "the reserved __proto__ name",
      names: ["__proto__"],
      message: "__proto__ is not a supported profile environment name; nothing was saved.",
    },
    {
      name: "a duplicated name",
      names: ["KEY", "KEY"],
      message:
        "Use --prompt-env NAME once per unique environment name (letters, digits and underscores).",
    },
    {
      name: "an empty list",
      names: [],
      message:
        "Use --prompt-env NAME once per unique environment name (letters, digits and underscores).",
    },
  ])("rejects $name", ({ names, message }) => {
    let failure: unknown;
    try {
      validateProfileEnvironmentNames(names);
    } catch (caught) {
      failure = caught;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ name: "Error", message });
  });

  it("returns distinct valid names unchanged", () => {
    expect(validateProfileEnvironmentNames(["KEY", "OTHER_KEY", "_PRIVATE9"])).toEqual([
      "KEY",
      "OTHER_KEY",
      "_PRIVATE9",
    ]);
  });
});
