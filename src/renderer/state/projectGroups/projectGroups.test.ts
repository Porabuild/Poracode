import { describe, expect, it } from "vitest";
import type { Project } from "@/shared/contracts";
import {
  deriveProjectGroups,
  combineGroups,
  groupProjectRows,
  linkGroupMembers,
  syncedMembers,
  unconfirmedMembers,
  projectEnvironmentKey,
  separateFromGroup,
  type ProjectGroup,
  type ProjectGroupOverrides,
} from "./projectGroups";
import { pickGroupMember } from "./useProjectGroups";

function local(id: string, name = id, overrides: Partial<Project> = {}): Project {
  return {
    id,
    name,
    location: { kind: "windows", path: `E:\\work\\${id}` },
    createdAt: "2026-07-13T10:00:00.000Z",
    ...overrides,
  };
}

function remote(server: string, remoteId: string, name = remoteId): Project {
  return {
    id: `remote:${server}:project:${remoteId}`,
    name,
    remoteServerId: server,
    remoteId,
    location: { kind: "posix", path: `/Users/me/${remoteId}`, remoteServerId: server },
    createdAt: "2026-07-13T10:00:00.000Z",
  };
}

const NONE: ProjectGroupOverrides = { manualGroups: {} };
const noRepo = () => null;

function ids(index: ReturnType<typeof deriveProjectGroups>): string[][] {
  return index.groups.map((group) => group.members.map((member) => member.id));
}

function fixtureGroup(
  id: string,
  anchor: Project,
  members: Project[],
  syncKeys: Map<string, string | null>,
): ProjectGroup {
  return { id, anchor, members, syncKeys };
}

function fixtureIndex(
  groups: ProjectGroup[],
  byId: Array<[string, number]>,
): ReturnType<typeof deriveProjectGroups> {
  return { groups, groupByProjectId: new Map(byId.map(([id, index]) => [id, groups[index]!])) };
}

describe("deriveProjectGroups", () => {
  it("honors separate and join overrides", () => {
    const mac = remote("mac", "x", "App");
    const other = remote("mac2", "z", "Different");
    const projects = [local("a", "App"), mac, other];
    const auto = deriveProjectGroups(projects, noRepo, NONE);
    const separated = separateFromGroup(NONE, mac.id);
    expect(ids(deriveProjectGroups(projects, noRepo, separated))).toEqual([
      ["a"],
      [mac.id],
      [other.id],
    ]);

    const joined = combineGroups(
      NONE,
      auto.groupByProjectId.get("a")!,
      auto.groupByProjectId.get(other.id)!,
    );
    expect(joined).not.toBeNull();
    expect(ids(deriveProjectGroups(projects, noRepo, joined!))).toEqual([["a", mac.id, other.id]]);
  });

  it("groups the same project name across environments, local first", () => {
    expect(
      deriveProjectGroups([remote("mac", "p1", "Pora.code"), local("pc", "pora.code")], noRepo, {
        manualGroups: {},
      }),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "pc",
            local("pc", "pora.code"),
            [local("pc", "pora.code"), remote("mac", "p1", "Pora.code")],
            new Map([
              ["pc", null],
              ["remote:mac:project:p1", null],
            ]),
          ),
        ],
        [
          ["pc", 0],
          ["remote:mac:project:p1", 0],
        ],
      ),
    );
  });

  it("never puts two rows from one environment in a group", () => {
    expect(
      deriveProjectGroups([local("a", "App"), local("b", "App")], noRepo, { manualGroups: {} }),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup("a", local("a", "App"), [local("a", "App")], new Map([["a", null]])),
          fixtureGroup("b", local("b", "App"), [local("b", "App")], new Map([["b", null]])),
        ],
        [
          ["a", 0],
          ["b", 1],
        ],
      ),
    );
  });

  it("keeps a WSL checkout as its own environment", () => {
    expect(
      deriveProjectGroups(
        [
          local("a", "App"),
          local("w", "App", {
            location: {
              distro: "Ubuntu",
              kind: "wsl",
              linuxPath: "/home/me/app",
              uncPath: "\\\\wsl$",
            },
          }),
        ],
        noRepo,
        { manualGroups: {} },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "a",
            local("a", "App"),
            [
              local("a", "App"),
              local("w", "App", {
                location: {
                  distro: "Ubuntu",
                  kind: "wsl",
                  linuxPath: "/home/me/app",
                  uncPath: "\\\\wsl$",
                },
              }),
            ],
            new Map([
              ["a", null],
              ["w", null],
            ]),
          ),
        ],
        [
          ["a", 0],
          ["w", 0],
        ],
      ),
    );
  });

  it("orders environments like the machine list: Local, WSL, then paired machines", () => {
    expect(
      deriveProjectGroups(
        [
          remote("mac", "x", "App"),
          local("w", "App", {
            location: {
              distro: "Ubuntu",
              kind: "wsl",
              linuxPath: "/home/me/app",
              uncPath: "\\wsl$",
            },
          }),
          local("a", "App"),
        ],
        noRepo,
        { manualGroups: {} },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "a",
            local("a", "App"),
            [
              local("a", "App"),
              local("w", "App", {
                location: {
                  distro: "Ubuntu",
                  kind: "wsl",
                  linuxPath: "/home/me/app",
                  uncPath: "\\wsl$",
                },
              }),
              remote("mac", "x", "App"),
            ],
            new Map([
              ["a", null],
              ["w", null],
              ["remote:mac:project:x", null],
            ]),
          ),
        ],
        [
          ["a", 0],
          ["w", 0],
          ["remote:mac:project:x", 0],
        ],
      ),
    );
  });

  it("lets known origins override names in both directions", () => {
    const repos: Record<string, string> = {
      a: "github.com/me/app",
      "remote:mac:project:x": "github.com/me/app",
      b: "github.com/me/other",
      "remote:mac2:project:y": "github.com/someone/else",
    };
    expect(
      deriveProjectGroups(
        [
          local("a", "App"),
          remote("mac", "x", "Renamed"),
          local("b", "Same"),
          remote("mac2", "y", "Same"),
        ],
        (project) => repos[project.id] ?? null,
        { manualGroups: {} },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "a",
            local("a", "App"),
            [local("a", "App"), remote("mac", "x", "Renamed")],
            new Map([
              ["a", "github.com/me/app"],
              ["remote:mac:project:x", "github.com/me/app"],
            ]),
          ),
          fixtureGroup(
            "b",
            local("b", "Same"),
            [local("b", "Same")],
            new Map([["b", "github.com/me/other"]]),
          ),
          fixtureGroup(
            "remote:mac2:project:y",
            remote("mac2", "y", "Same"),
            [remote("mac2", "y", "Same")],
            new Map([["remote:mac2:project:y", "github.com/someone/else"]]),
          ),
        ],
        [
          ["a", 0],
          ["remote:mac:project:x", 0],
          ["b", 1],
          ["remote:mac2:project:y", 2],
        ],
      ),
    );
  });

  it("falls back to the name when only one side's origin is known", () => {
    expect(
      deriveProjectGroups(
        [local("a", "App"), remote("mac", "x", "App")],
        (project) => (project.id === "a" ? "github.com/me/app" : null),
        { manualGroups: {} },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "a",
            local("a", "App"),
            [local("a", "App"), remote("mac", "x", "App")],
            new Map([
              ["a", "github.com/me/app"],
              ["remote:mac:project:x", null],
            ]),
          ),
        ],
        [
          ["a", 0],
          ["remote:mac:project:x", 0],
        ],
      ),
    );
  });

  it("groups Home rows from distinct machines with null sync keys", () => {
    expect(
      deriveProjectGroups(
        [local("__lightcode_home__", "Home"), remote("mac", "__lightcode_home__", "Home")],
        noRepo,
        { manualGroups: {} },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "__lightcode_home__",
            local("__lightcode_home__", "Home"),
            [local("__lightcode_home__", "Home"), remote("mac", "__lightcode_home__", "Home")],
            new Map([
              ["__lightcode_home__", null],
              ["remote:mac:project:__lightcode_home__", null],
            ]),
          ),
        ],
        [
          ["__lightcode_home__", 0],
          ["remote:mac:project:__lightcode_home__", 0],
        ],
      ),
    );
  });

  it("never merges a real home-folder project or ordinary project named Home into Home", () => {
    expect(
      deriveProjectGroups(
        [
          local("__lightcode_home__", "Home"),
          local("real-home", "sdsle", { location: { kind: "windows", path: "C:\\Users\\me" } }),
          local("named-home", "Home"),
          remote("mac", "__lightcode_home__", "Home"),
        ],
        noRepo,
        { manualGroups: {} },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "__lightcode_home__",
            local("__lightcode_home__", "Home"),
            [local("__lightcode_home__", "Home"), remote("mac", "__lightcode_home__", "Home")],
            new Map([
              ["__lightcode_home__", null],
              ["remote:mac:project:__lightcode_home__", null],
            ]),
          ),
          fixtureGroup(
            "real-home",
            local("real-home", "sdsle", { location: { kind: "windows", path: "C:\\Users\\me" } }),
            [local("real-home", "sdsle", { location: { kind: "windows", path: "C:\\Users\\me" } })],
            new Map([["real-home", null]]),
          ),
          fixtureGroup(
            "named-home",
            local("named-home", "Home"),
            [local("named-home", "Home")],
            new Map([["named-home", null]]),
          ),
        ],
        [
          ["__lightcode_home__", 0],
          ["remote:mac:project:__lightcode_home__", 0],
          ["real-home", 1],
          ["named-home", 2],
        ],
      ),
    );
  });

  it("ignores repository identity and manual tokens for Home", () => {
    expect(
      deriveProjectGroups(
        [local("__lightcode_home__", "Home"), remote("mac", "__lightcode_home__", "Home")],
        () => "github.com/me/app",
        {
          manualGroups: {
            __lightcode_home__: "group:home",
            "remote:mac:project:__lightcode_home__": "group:other",
          },
        },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "__lightcode_home__",
            local("__lightcode_home__", "Home"),
            [local("__lightcode_home__", "Home"), remote("mac", "__lightcode_home__", "Home")],
            new Map([
              ["__lightcode_home__", null],
              ["remote:mac:project:__lightcode_home__", null],
            ]),
          ),
        ],
        [
          ["__lightcode_home__", 0],
          ["remote:mac:project:__lightcode_home__", 0],
        ],
      ),
    );
  });

  it("keeps a same-machine Home row separate instead of merging environments", () => {
    expect(
      deriveProjectGroups(
        [
          remote("mac", "__lightcode_home__", "Home"),
          local("remote:mac:project:duplicate:project:__lightcode_home__", "Home", {
            location: {
              kind: "posix",
              path: "/Users/me/__lightcode_home__",
              remoteServerId: "mac",
            },
            remoteId: "__lightcode_home__",
            remoteServerId: "mac",
          }),
        ],
        noRepo,
        { manualGroups: {} },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "remote:mac:project:__lightcode_home__",
            remote("mac", "__lightcode_home__", "Home"),
            [remote("mac", "__lightcode_home__", "Home")],
            new Map([["remote:mac:project:__lightcode_home__", null]]),
          ),
          fixtureGroup(
            "remote:mac:project:duplicate:project:__lightcode_home__",
            local("remote:mac:project:duplicate:project:__lightcode_home__", "Home", {
              location: {
                kind: "posix",
                path: "/Users/me/__lightcode_home__",
                remoteServerId: "mac",
              },
              remoteId: "__lightcode_home__",
              remoteServerId: "mac",
            }),
            [
              local("remote:mac:project:duplicate:project:__lightcode_home__", "Home", {
                location: {
                  kind: "posix",
                  path: "/Users/me/__lightcode_home__",
                  remoteServerId: "mac",
                },
                remoteId: "__lightcode_home__",
                remoteServerId: "mac",
              }),
            ],
            new Map([["remote:mac:project:duplicate:project:__lightcode_home__", null]]),
          ),
        ],
        [
          ["remote:mac:project:__lightcode_home__", 0],
          ["remote:mac:project:duplicate:project:__lightcode_home__", 1],
        ],
      ),
    );
  });

  it("two possible groups from the overlapping environment fixture", () => {
    expect(
      deriveProjectGroups(
        [local("a", "App"), remote("mac", "x", "App"), remote("mac", "y", "Other")],
        noRepo,
        { manualGroups: {} },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "a",
            local("a", "App"),
            [local("a", "App"), remote("mac", "x", "App")],
            new Map([
              ["a", null],
              ["remote:mac:project:x", null],
            ]),
          ),
          fixtureGroup(
            "remote:mac:project:y",
            remote("mac", "y", "Other"),
            [remote("mac", "y", "Other")],
            new Map([["remote:mac:project:y", null]]),
          ),
        ],
        [
          ["a", 0],
          ["remote:mac:project:x", 0],
          ["remote:mac:project:y", 1],
        ],
      ),
    );
  });

  it("keeps the earliest member's position in the input order", () => {
    expect(
      deriveProjectGroups([remote("mac", "b", "B"), local("a", "A"), local("b", "B")], noRepo, {
        manualGroups: {},
      }),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "b",
            local("b", "B"),
            [local("b", "B"), remote("mac", "b", "B")],
            new Map([
              ["b", null],
              ["remote:mac:project:b", null],
            ]),
          ),
          fixtureGroup("a", local("a", "A"), [local("a", "A")], new Map([["a", null]])),
        ],
        [
          ["b", 0],
          ["remote:mac:project:b", 0],
          ["a", 1],
        ],
      ),
    );
  });

  it("keeps a manual group to one row per environment", () => {
    expect(
      deriveProjectGroups(
        [local("a", "One"), local("b", "Two"), remote("mac", "x", "Three")],
        noRepo,
        { manualGroups: { a: "g", b: "g", "remote:mac:project:x": "g" } },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "a",
            local("a", "One"),
            [local("a", "One"), remote("mac", "x", "Three")],
            new Map([
              ["a", "manual:g"],
              ["remote:mac:project:x", "manual:g"],
            ]),
          ),
          fixtureGroup("b", local("b", "Two"), [local("b", "Two")], new Map([["b", "manual:g"]])),
        ],
        [
          ["a", 0],
          ["remote:mac:project:x", 0],
          ["b", 1],
        ],
      ),
    );
  });

  it("moves the group id to the next member when the anchor is separated", () => {
    expect(
      deriveProjectGroups(
        [local("a", "App"), remote("mac", "x", "App"), remote("mac2", "y", "App")],
        noRepo,
        { manualGroups: { a: "solo:a" } },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "a",
            local("a", "App"),
            [local("a", "App")],
            new Map([["a", "manual:solo:a"]]),
          ),
          fixtureGroup(
            "remote:mac:project:x",
            remote("mac", "x", "App"),
            [remote("mac", "x", "App"), remote("mac2", "y", "App")],
            new Map([
              ["remote:mac:project:x", null],
              ["remote:mac2:project:y", null],
            ]),
          ),
        ],
        [
          ["a", 0],
          ["remote:mac:project:x", 1],
          ["remote:mac2:project:y", 1],
        ],
      ),
    );
  });

  it("matches names regardless of case and surrounding spaces, never empty names", () => {
    expect(
      deriveProjectGroups(
        [local("a", " App "), remote("mac", "x", "app"), local("e", "  "), remote("mac", "z", "")],
        noRepo,
        { manualGroups: {} },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "a",
            local("a", " App "),
            [local("a", " App "), remote("mac", "x", "app")],
            new Map([
              ["a", null],
              ["remote:mac:project:x", null],
            ]),
          ),
          fixtureGroup("e", local("e", "  "), [local("e", "  ")], new Map([["e", null]])),
          fixtureGroup(
            "remote:mac:project:z",
            remote("mac", "z", ""),
            [remote("mac", "z", "")],
            new Map([["remote:mac:project:z", null]]),
          ),
        ],
        [
          ["a", 0],
          ["remote:mac:project:x", 0],
          ["e", 1],
          ["remote:mac:project:z", 2],
        ],
      ),
    );
  });

  it("the three-project fixture used by the row list", () => {
    expect(
      deriveProjectGroups(
        [remote("mac", "x", "App"), local("b", "Beta"), local("a", "App")],
        noRepo,
        { manualGroups: {} },
      ),
    ).toEqual(
      fixtureIndex(
        [
          fixtureGroup(
            "a",
            local("a", "App"),
            [local("a", "App"), remote("mac", "x", "App")],
            new Map([
              ["a", null],
              ["remote:mac:project:x", null],
            ]),
          ),
          fixtureGroup("b", local("b", "Beta"), [local("b", "Beta")], new Map([["b", null]])),
        ],
        [
          ["a", 0],
          ["remote:mac:project:x", 0],
          ["b", 1],
        ],
      ),
    );
  });
});

describe("linked members", () => {
  it("links members only by a shared known origin or a manual group", () => {
    const projects = [local("a", "App"), remote("mac", "x", "App"), remote("mac2", "y", "App")];
    const repos: Record<string, string> = {
      a: "github.com/me/app",
      [remote("mac", "x").id]: "github.com/me/app",
    };
    const index = deriveProjectGroups(projects, (project) => repos[project.id] ?? null, NONE);
    const group = index.groupByProjectId.get("a")!;
    expect(group.members.map((member) => member.id)).toHaveLength(3);
    expect(syncedMembers(group, "a").map((member) => member.id)).toEqual([
      "a",
      remote("mac", "x").id,
    ]);
    expect(unconfirmedMembers(group, "a").map((member) => member.id)).toEqual([
      remote("mac2", "y").id,
    ]);
    // The name-only member shares settings with nobody but itself.
    expect(syncedMembers(group, remote("mac2", "y").id).map((member) => member.id)).toEqual([
      remote("mac2", "y").id,
    ]);

    const linked = deriveProjectGroups(projects, noRepo, linkGroupMembers(NONE, group));
    const linkedGroup = linked.groupByProjectId.get("a")!;
    expect(syncedMembers(linkedGroup, "a")).toHaveLength(3);
  });

  it("never re-links a separated row when its old group is linked again", () => {
    const projects = [local("a", "One"), remote("mac", "b", "Two"), remote("mac2", "d", "Three")];
    const index = (overrides: ProjectGroupOverrides) =>
      deriveProjectGroups(projects, noRepo, overrides);
    const linked = combineGroups(
      NONE,
      index(NONE).groupByProjectId.get("a")!,
      index(NONE).groupByProjectId.get(remote("mac", "b").id)!,
    )!;
    const separated = separateFromGroup(linked, "a");
    const relinked = combineGroups(
      separated,
      index(separated).groupByProjectId.get("a")!,
      index(separated).groupByProjectId.get(remote("mac2", "d").id)!,
    )!;
    expect(ids(index(relinked))).toEqual([["a", remote("mac2", "d").id], [remote("mac", "b").id]]);
  });
});

describe("groupProjectRows", () => {
  it("all listed members in group order", () => {
    expect(
      groupProjectRows(
        [remote("mac", "x", "App"), local("b", "Beta"), local("a", "App")],
        fixtureIndex(
          [
            fixtureGroup(
              "a",
              local("a", "App"),
              [local("a", "App"), remote("mac", "x", "App")],
              new Map([
                ["a", null],
                ["remote:mac:project:x", null],
              ]),
            ),
            fixtureGroup("b", local("b", "Beta"), [local("b", "Beta")], new Map([["b", null]])),
          ],
          [
            ["a", 0],
            ["remote:mac:project:x", 0],
            ["b", 1],
          ],
        ),
      ),
    ).toEqual([
      {
        group: fixtureGroup(
          "a",
          local("a", "App"),
          [local("a", "App"), remote("mac", "x", "App")],
          new Map([
            ["a", null],
            ["remote:mac:project:x", null],
          ]),
        ),
        id: "a",
        members: [local("a", "App"), remote("mac", "x", "App")],
      },
      {
        group: fixtureGroup("b", local("b", "Beta"), [local("b", "Beta")], new Map([["b", null]])),
        id: "b",
        members: [local("b", "Beta")],
      },
    ]);
  });

  it("only the remote member is listed", () => {
    expect(
      groupProjectRows(
        [remote("mac", "x", "App")],
        fixtureIndex(
          [
            fixtureGroup(
              "a",
              local("a", "App"),
              [local("a", "App"), remote("mac", "x", "App")],
              new Map([
                ["a", null],
                ["remote:mac:project:x", null],
              ]),
            ),
            fixtureGroup("b", local("b", "Beta"), [local("b", "Beta")], new Map([["b", null]])),
          ],
          [
            ["a", 0],
            ["remote:mac:project:x", 0],
            ["b", 1],
          ],
        ),
      ),
    ).toEqual([
      {
        group: fixtureGroup(
          "a",
          local("a", "App"),
          [local("a", "App"), remote("mac", "x", "App")],
          new Map([
            ["a", null],
            ["remote:mac:project:x", null],
          ]),
        ),
        id: "remote:mac:project:x",
        members: [remote("mac", "x", "App")],
      },
    ]);
  });
});

describe("pickGroupMember", () => {
  const members = [local("a", "App"), remote("mac", "x", "App"), remote("mac2", "y", "App")];

  it("the most recent usable member", () => {
    expect(
      pickGroupMember(members, () => true, {
        "remote:mac2:project:y": 20,
        "remote:mac:project:x": 10,
      }),
    ).toEqual(remote("mac2", "y", "App"));
  });

  it("the next usable member after the most recent one", () => {
    expect(
      pickGroupMember(members, (project) => project.id !== remote("mac2", "y").id, {
        "remote:mac2:project:y": 20,
        "remote:mac:project:x": 10,
      }),
    ).toEqual(remote("mac", "x", "App"));
  });

  it("a local fallback with no recent choices", () => {
    expect(pickGroupMember(members, () => true, {})).toEqual(local("a", "App"));
  });

  it("no member passes the usability predicate", () => {
    expect(pickGroupMember(members, () => false, {})).toEqual(undefined);
  });
});

describe("separateFromGroup", () => {
  it("a solo override for the current anchor", () => {
    expect(separateFromGroup({ manualGroups: {} }, "a")).toEqual({ manualGroups: { a: "solo:a" } });
  });
});

describe("combineGroups", () => {
  it("two groups sharing the same paired environment", () => {
    expect(
      combineGroups(
        { manualGroups: {} },
        fixtureGroup(
          "a",
          local("a", "App"),
          [local("a", "App"), remote("mac", "x", "App")],
          new Map([
            ["a", null],
            ["remote:mac:project:x", null],
          ]),
        ),
        fixtureGroup(
          "remote:mac:project:y",
          remote("mac", "y", "Other"),
          [remote("mac", "y", "Other")],
          new Map([["remote:mac:project:y", null]]),
        ),
      ),
    ).toEqual(null);
  });
});

describe("projectEnvironmentKey", () => {
  it("a WSL checkout environment key", () => {
    expect(
      projectEnvironmentKey(
        local("w", "App", {
          location: {
            distro: "Ubuntu",
            kind: "wsl",
            linuxPath: "/home/me/app",
            uncPath: "\\\\wsl$",
          },
        }),
      ),
    ).toEqual("local/wsl:Ubuntu");
  });
});
