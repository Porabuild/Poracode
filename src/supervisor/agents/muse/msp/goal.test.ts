import { describe, expect, it } from "vitest";
import { mapMuseGoalMetadata } from "./goal";

describe("mapMuseGoalMetadata", () => {
  describe("maps active statuses with pause controls", () => {
    it.each([
      { name: "active", input: "active" },
      { name: "running", input: "running" },
      { name: "underscore form", input: "in_progress" },
      { name: "camelCase form", input: "inProgress" },
    ])("$name", ({ input }) => {
      const raw = input;
      expect(mapMuseGoalMetadata(raw)).toEqual({
        status: "active",
        availableActions: ["edit", "pause", "clear"],
      });
    });
  });

  describe("maps paused statuses with resume controls", () => {
    it.each([
      { name: "paused", input: "paused" },
      { name: "parked", input: "parked" },
      { name: "blocked", input: "blocked" },
      { name: "waiting", input: "waiting" },
    ])("$name", ({ input }) => {
      const raw = input;
      expect(mapMuseGoalMetadata(raw)).toEqual({
        status: "paused",
        availableActions: ["edit", "resume", "clear"],
      });
    });
  });

  describe("maps budget limited statuses with retry controls", () => {
    it.each([
      { name: "budget with underscore", input: "budget_limited" },
      { name: "budget without underscore", input: "budgetlimited" },
      { name: "usage without underscore", input: "usagelimited" },
      { name: "usage with underscore", input: "usage_limited" },
    ])("$name", ({ input }) => {
      const raw = input;
      expect(mapMuseGoalMetadata(raw)).toEqual({
        status: "budget_limited",
        availableActions: ["edit", "resume", "clear"],
      });
    });
  });

  describe("maps terminal statuses without controls", () => {
    it("completed", () => {
      expect(mapMuseGoalMetadata("completed")).toEqual({
        status: "complete",
        availableActions: [],
      });
    });

    it("complete", () => {
      expect(mapMuseGoalMetadata("complete")).toEqual({ status: "complete", availableActions: [] });
    });

    it("success", () => {
      expect(mapMuseGoalMetadata("success")).toEqual({ status: "complete", availableActions: [] });
    });

    it("failed", () => {
      expect(mapMuseGoalMetadata("failed")).toEqual({ status: "failed", availableActions: [] });
    });

    it("cancelled", () => {
      expect(mapMuseGoalMetadata("cancelled")).toEqual({
        status: "cancelled",
        availableActions: [],
      });
    });

    it("canceled", () => {
      expect(mapMuseGoalMetadata("canceled")).toEqual({
        status: "cancelled",
        availableActions: [],
      });
    });
  });

  describe("defaults unknown statuses to active with pause controls", () => {
    it("undefined", () => {
      expect(mapMuseGoalMetadata(undefined)).toEqual({
        status: "active",
        availableActions: ["edit", "pause", "clear"],
      });
    });

    it("string (13 chars)", () => {
      expect(mapMuseGoalMetadata("something-new")).toEqual({
        status: "active",
        availableActions: ["edit", "pause", "clear"],
      });
    });
  });
});
