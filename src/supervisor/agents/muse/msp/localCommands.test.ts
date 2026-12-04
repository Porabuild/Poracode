import { describe, expect, it } from "vitest";
import { resolveThreadTitlePrompt } from "@/shared/threadTitle";
import { museDefaultCapabilities } from "../detection";

import { isMuseCompactCommand, museGoalCommandMethod, parseMuseGoalCommand } from "./localCommands";

describe("isMuseCompactCommand", () => {
  describe("matches the bare gesture regardless of case and padding", () => {
    it("plain compact gesture", () => {
      expect(isMuseCompactCommand("/compact")).toBe(true);
    });

    it("padded compact gesture", () => {
      expect(isMuseCompactCommand("  /compact  ")).toBe(true);
    });

    it("uppercase compact gesture", () => {
      expect(isMuseCompactCommand("/COMPACT")).toBe(true);
    });
  });

  it('isMuseCompactCommand maps "/compact now"', () => {
    expect(isMuseCompactCommand("/compact now")).toBe(false);
  });

  it('isMuseCompactCommand maps "please run /compact"', () => {
    expect(isMuseCompactCommand("please run /compact")).toBe(false);
  });

  it('isMuseCompactCommand maps "compact"', () => {
    expect(isMuseCompactCommand("compact")).toBe(false);
  });

  it('isMuseCompactCommand maps ""', () => {
    expect(isMuseCompactCommand("")).toBe(false);
  });
});

describe("parseMuseGoalCommand", () => {
  describe("parses the bare view gesture", () => {
    it("path-like string (5 chars)", () => {
      expect(parseMuseGoalCommand("/goal")).toEqual({ kind: "view" });
    });

    it("path-like string (9 chars)", () => {
      expect(parseMuseGoalCommand("  /GOAL  ")).toEqual({ kind: "view" });
    });
  });

  it("sets any other text as the objective", () => {
    expect(parseMuseGoalCommand("/goal Ship the feature")).toEqual({
      kind: "set",
      objective: "Ship the feature",
    });
  });

  it('parseMuseGoalCommand maps "/goal pause"', () => {
    expect(parseMuseGoalCommand("/goal pause")).toEqual({ kind: "pause" });
  });

  it('parseMuseGoalCommand maps "/goal RESUME"', () => {
    expect(parseMuseGoalCommand("/goal RESUME")).toEqual({ kind: "resume" });
  });

  it('parseMuseGoalCommand maps "/goal Clear"', () => {
    expect(parseMuseGoalCommand("/goal Clear")).toEqual({ kind: "clear" });
  });

  it('parseMuseGoalCommand maps "/goal reset"', () => {
    expect(parseMuseGoalCommand("/goal reset")).toEqual({ kind: "clear" });
  });

  describe("parses edit with an objective and flags a bare edit", () => {
    it("path-like string (25 chars)", () => {
      expect(parseMuseGoalCommand("/goal edit Ship it faster")).toEqual({
        kind: "edit",
        objective: "Ship it faster",
      });
    });

    it("path-like string (10 chars)", () => {
      expect(parseMuseGoalCommand("/goal edit")).toEqual({ kind: "editUsage" });
    });

    it("path-like string (13 chars)", () => {
      expect(parseMuseGoalCommand("/goal edit   ")).toEqual({ kind: "editUsage" });
    });
  });

  describe("keeps objectives that start with a verb word as set", () => {
    it("objective starting with pause", () => {
      expect(parseMuseGoalCommand("/goal pause for thought")).toEqual({
        kind: "set",
        objective: "pause for thought",
      });
    });

    it("objective starting with clear", () => {
      expect(parseMuseGoalCommand("/goal clear the backlog")).toEqual({
        kind: "set",
        objective: "clear the backlog",
      });
    });
  });

  it('parseMuseGoalCommand maps "/compact"', () => {
    expect(parseMuseGoalCommand("/compact")).toBeUndefined();
  });

  it('parseMuseGoalCommand maps "please /goal"', () => {
    expect(parseMuseGoalCommand("please /goal")).toBeUndefined();
  });

  it('parseMuseGoalCommand maps "goal"', () => {
    expect(parseMuseGoalCommand("goal")).toBeUndefined();
  });

  it('parseMuseGoalCommand maps ""', () => {
    expect(parseMuseGoalCommand("")).toBeUndefined();
  });
});

describe("museGoalCommandMethod", () => {
  describe("maps parsed gestures and dock controls to goal RPCs", () => {
    it("set maps to goal/set", () => {
      expect(museGoalCommandMethod("set")).toBe("goal/set");
    });

    it("edit maps to goal/edit", () => {
      expect(museGoalCommandMethod("edit")).toBe("goal/edit");
    });

    it("pause maps to goal/pause", () => {
      expect(museGoalCommandMethod("pause")).toBe("goal/pause");
    });

    it("resume maps to goal/resume", () => {
      expect(museGoalCommandMethod("resume")).toBe("goal/resume");
    });

    it("clear maps to goal/clear", () => {
      expect(museGoalCommandMethod("clear")).toBe("goal/clear");
    });

    it("view has no RPC", () => {
      expect(museGoalCommandMethod("view")).toBeUndefined();
    });

    it("unknown control has no RPC", () => {
      expect(museGoalCommandMethod("editUsage")).toBeUndefined();
    });
  });
});

describe("Muse /goal thread titles", () => {
  const cases: [string, string][] = [
    ["/goal Reply with a haiku", "Reply with a haiku"],
    ["/GOAL   reply with a haiku ", "reply with a haiku"],
    ["/goal edit Ship the fix", "Ship the fix"],
    ["/goal edit pause", "pause"],
    ["/goal pause for thought", "pause for thought"],
    ["/goal editorial pass", "editorial pass"],
    ["/goal", "/goal"],
    ["/goal edit", "/goal edit"],
    ["/goal pause", "/goal pause"],
    ["/goal Resume", "/goal Resume"],
    ["/goal clear", "/goal clear"],
    ["/goal reset", "/goal reset"],
    ["/goal off", "/goal off"],
    ["/goal none", "/goal none"],
    ["/goals are nice", "/goals are nice"],
    ["/compact", "/compact"],
    ["Explain the build", "Explain the build"],
  ];

  it.each(cases)(
    "titles %j from exactly what the goal parser treats as the objective",
    (prompt, expectedTitle) => {
      expect(resolveThreadTitlePrompt(prompt, museDefaultCapabilities.threadTitleCommands)).toBe(
        expectedTitle,
      );
      const command = parseMuseGoalCommand(prompt);
      const parserTitle =
        command?.kind === "set" || command?.kind === "edit" ? command.objective : prompt;
      expect(parserTitle).toBe(expectedTitle);
    },
  );
});
