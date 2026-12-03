import { describe, it, expect } from "vitest";
import {
  HOME_PROJECT_ID,
  HOME_PROJECT_NAME,
  isHomeProjectId,
  isHomeProject,
  isHomeScopeLocation,
} from "./homeScope";

describe("homeScope constants", () => {
  it("HOME_PROJECT_ID has expected value", () => {
    expect(HOME_PROJECT_ID).toBe("__lightcode_home__");
  });

  it("HOME_PROJECT_NAME has expected value", () => {
    expect(HOME_PROJECT_NAME).toBe("Home");
  });
});

describe("isHomeProjectId", () => {
  it("returns true for the home project id", () => {
    expect(isHomeProjectId("__lightcode_home__")).toBe(true);
  });

  it("returns false for a different id", () => {
    expect(isHomeProjectId("other-project")).toBe(false);
  });

  it("returns false for undefined", () => {
    expect(isHomeProjectId(undefined)).toBe(false);
  });

  it("recognizes a mirrored remote host project Home row id", () => {
    expect(isHomeProjectId("remote:host:project:__lightcode_home__")).toBe(true);
  });

  it("rejects a mirrored remote host project id for a regular repo", () => {
    expect(isHomeProjectId("remote:host:project:repo")).toBe(false);
  });

  it("rejects a mirrored remote host thread row id", () => {
    expect(isHomeProjectId("remote:host:thread:__lightcode_home__")).toBe(false);
  });

  it("rejects a Home row id with the local:project: prefix", () => {
    expect(isHomeProjectId("local:project:__lightcode_home__")).toBe(false);
  });
});

describe("isHomeProject", () => {
  it("recognizes a projected host Home scope without treating a regular remote project as Home", () => {
    expect(
      isHomeProject({ id: "remote:host:project:__lightcode_home__", remoteId: HOME_PROJECT_ID }),
    ).toBe(true);
    expect(isHomeProject({ id: "remote:host:project:repo", remoteId: "repo" })).toBe(false);
  });
  it("returns true for a project with the home id", () => {
    expect(isHomeProject({ id: "__lightcode_home__" })).toBe(true);
  });

  it("returns false for a project with a different id", () => {
    expect(isHomeProject({ id: "some-other-project" })).toBe(false);
  });

  it("returns false for undefined", () => {
    expect(isHomeProject(undefined)).toBe(false);
  });
});

describe("isHomeScopeLocation", () => {
  it("treats a Windows user home directory as Home scope", () => {
    expect(isHomeScopeLocation({ kind: "windows", path: "C:\\Users\\me" })).toBe(true);
  });

  it("treats a POSIX user home directory as Home scope", () => {
    expect(isHomeScopeLocation({ kind: "posix", path: "/home/me" })).toBe(true);
  });

  it("treats a WSL user home directory as Home scope", () => {
    expect(
      isHomeScopeLocation({
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/me",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me",
      }),
    ).toBe(true);
  });

  it("rejects a Windows Documents folder under the user home", () => {
    expect(isHomeScopeLocation({ kind: "windows", path: "C:\\Users\\me\\Documents" })).toBe(false);
  });

  it("rejects a Windows repo outside the user home", () => {
    expect(isHomeScopeLocation({ kind: "windows", path: "C:\\repo" })).toBe(false);
  });

  it("rejects a POSIX repo under the user home", () => {
    expect(isHomeScopeLocation({ kind: "posix", path: "/home/me/src/app" })).toBe(false);
  });
});
