// @vitest-environment node

import { describe, expect, it } from "vitest";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import {
  filterSyncedRemoteProjects,
  isRemoteProjectSynced,
  selectableRemoteProjects,
  withRemoteProjectSync,
} from "./projectSync";

const projects = [{ id: HOME_PROJECT_ID }, { id: "p1" }, { id: "p2" }] as const;

describe("isRemoteProjectSynced", () => {
  describe("syncs anything the user has not excluded", () => {
    it("string (2 chars), undefined", () => {
      expect(isRemoteProjectSynced("p1", undefined)).toBe(true);
    });

    it("string (2 chars), empty array", () => {
      expect(isRemoteProjectSynced("p1", [])).toBe(true);
    });

    it("string (2 chars), array with 1 element", () => {
      expect(isRemoteProjectSynced("p1", ["p2"])).toBe(true);
    });
  });

  it("skips excluded projects", () => {
    expect(isRemoteProjectSynced("p1", ["p1"])).toBe(false);
  });

  it("always syncs the remote's built-in Home scope row", () => {
    expect(isRemoteProjectSynced(HOME_PROJECT_ID, undefined)).toBe(true);
  });

  it("ignores a legacy exclusion that names the Home scope row", () => {
    expect(isRemoteProjectSynced(HOME_PROJECT_ID, [HOME_PROJECT_ID])).toBe(true);
  });
});

describe("filterSyncedRemoteProjects", () => {
  it("keeps the built-in host scope on every client profile", () => {
    expect(filterSyncedRemoteProjects([{ id: HOME_PROJECT_ID }], undefined)).toEqual([
      { id: HOME_PROJECT_ID },
    ]);
    expect(filterSyncedRemoteProjects(projects, ["p2"])).toEqual([
      { id: HOME_PROJECT_ID },
      { id: "p1" },
    ]);
  });

  it("still applies regular exclusions and legacy Home exclusions never drop Home", () => {
    expect(filterSyncedRemoteProjects(projects, ["p2", HOME_PROJECT_ID])).toEqual([
      { id: HOME_PROJECT_ID },
      { id: "p1" },
    ]);
  });
});

describe("selectableRemoteProjects", () => {
  it("offers every real project regardless of exclusion", () => {
    expect(selectableRemoteProjects(projects)).toEqual([{ id: "p1" }, { id: "p2" }]);
  });
});

describe("withRemoteProjectSync", () => {
  it("records an exclusion", () => {
    expect(withRemoteProjectSync({}, "d1", "p1", false)).toEqual({ d1: ["p1"] });
  });

  it("prunes the server entry once nothing is excluded", () => {
    expect(withRemoteProjectSync({ d1: ["p1"] }, "d1", "p1", true)).toEqual({});
  });

  it("keeps other servers and other exclusions intact", () => {
    expect(withRemoteProjectSync({ d1: ["p1"], d2: ["p9"] }, "d1", "p2", false)).toEqual({
      d1: ["p1", "p2"],
      d2: ["p9"],
    });
  });

  describe("returns the same object when nothing changes", () => {
    it("project is already excluded", () => {
      const current = { d1: ["p1"] };
      expect(withRemoteProjectSync(current, "d1", "p1", false)).toBe(current);
    });

    it("project is already synced", () => {
      const current = { d1: ["p1"] };
      expect(withRemoteProjectSync(current, "d1", "p2", true)).toBe(current);
    });
  });
});
