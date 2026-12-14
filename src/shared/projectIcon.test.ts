import { describe, expect, it } from "vitest";
import { projectSchema } from "./contracts";
import {
  formatFileProjectIcon,
  formatLucideProjectIcon,
  isValidProjectIconDataUrl,
  MAX_PROJECT_ICON_DATA_URL_BYTES,
  parseProjectIcon,
  PROJECT_ICON_NONE,
  projectSupportsFileIcons,
  resolveProjectIconPath,
} from "./projectIcon";
import { projectMonogramInitial, projectMonogramVariant } from "./projectMonogram";

describe("parseProjectIcon", () => {
  it("an undefined icon value", () => {
    expect(parseProjectIcon(undefined)).toBeUndefined();
  });

  it("the auto kind", () => {
    expect(parseProjectIcon("auto")).toEqual({ kind: "auto" });
  });

  it("a lucide glyph without a colour", () => {
    expect(parseProjectIcon("lucide:rocket")).toEqual({ kind: "lucide", name: "rocket" });
  });

  it("a lucide glyph with a named colour", () => {
    expect(parseProjectIcon("lucide:rocket:red")).toEqual({
      kind: "lucide",
      name: "rocket",
      color: "red",
    });
  });

  it("a lucide glyph with hex colour digits", () => {
    // A custom colour rides in the same slot as its hex digits.
    expect(parseProjectIcon("lucide:rocket:5f6cd9")).toEqual({
      kind: "lucide",
      name: "rocket",
      color: "5f6cd9",
    });
  });

  it("a project-relative file path", () => {
    expect(parseProjectIcon("file:public/favicon.png")).toEqual({
      kind: "file",
      path: "public/favicon.png",
    });
  });

  it("an empty string", () => {
    expect(parseProjectIcon("")).toBeUndefined();
  });

  it("a lucide prefix without a glyph", () => {
    expect(parseProjectIcon("lucide:")).toBeUndefined();
  });

  it("a file prefix without a path", () => {
    expect(parseProjectIcon("file:")).toBeUndefined();
  });

  it("an unsupported kind", () => {
    expect(parseProjectIcon("emoji:rocket")).toBeUndefined();
  });

  it("an uppercase glyph token", () => {
    // Glyph names and colour ids are catalog tokens, so anything else is junk.
    expect(parseProjectIcon("lucide:Rocket")).toBeUndefined();
  });

  it("an uppercase colour token", () => {
    expect(parseProjectIcon("lucide:rocket:RED")).toBeUndefined();
  });

  it("an extra colon segment", () => {
    expect(parseProjectIcon("lucide:rocket:red:extra")).toBeUndefined();
  });

  it("an empty trailing colour", () => {
    expect(parseProjectIcon("lucide:rocket:")).toBeUndefined();
  });

  it("a NUL byte in a file path", () => {
    expect(parseProjectIcon("file:a\0b")).toBeUndefined();
  });

  it("an absolute Unix path", () => {
    // Absolute roots of every flavor.
    expect(parseProjectIcon("file:/etc/passwd")).toBeUndefined();
  });

  it("a Windows drive path", () => {
    expect(parseProjectIcon("file:C:/Windows/system32.dll")).toBeUndefined();
  });

  it("a scheme-like double-slash path", () => {
    expect(parseProjectIcon("file://server/share/icon.png")).toBeUndefined();
  });

  it("a Windows UNC backslash path", () => {
    expect(parseProjectIcon("file:\\\\wsl.localhost\\Ubuntu\\etc\\passwd")).toBeUndefined();
  });

  it("a leading parent-traversal segment", () => {
    // Traversal segments can never be legitimate for a project icon.
    expect(parseProjectIcon("file:../secret.png")).toBeUndefined();
  });

  it("a nested parent-traversal segment", () => {
    expect(parseProjectIcon("file:sub/../../secret.png")).toBeUndefined();
  });

  it("backslash parent-traversal segments", () => {
    expect(parseProjectIcon("file:..\\..\\secret.png")).toBeUndefined();
  });

  it("a backslash path separator", () => {
    // Stored paths are canonical forward-slash; backslashes are crafted values.
    expect(parseProjectIcon("file:public\\favicon.png")).toBeUndefined();
  });

  it("a doubled slash segment", () => {
    // Empty segments (double or trailing slashes) are rejected too.
    expect(parseProjectIcon("file:public//favicon.png")).toBeUndefined();
  });

  it("a trailing slash", () => {
    expect(parseProjectIcon("file:logo.png/")).toBeUndefined();
  });
});

describe("icon value formatters", () => {
  it("produces values parseProjectIcon accepts", () => {
    expect(parseProjectIcon(formatLucideProjectIcon("folder-git"))).toEqual({
      kind: "lucide",
      name: "folder-git",
    });
    expect(parseProjectIcon(formatFileProjectIcon("logo.svg"))).toEqual({
      kind: "file",
      path: "logo.svg",
    });
  });
});

describe("projectSupportsFileIcons", () => {
  it("is false for projects mirrored from another machine", () => {
    const localLocation = { kind: "windows" as const, path: "C:/repo" };
    expect(projectSupportsFileIcons({ location: localLocation })).toBe(true);
    expect(projectSupportsFileIcons({ remoteServerId: "desktop-1", location: localLocation })).toBe(
      false,
    );
    expect(
      projectSupportsFileIcons({
        location: { ...localLocation, remoteServerId: "desktop-1" },
      }),
    ).toBe(false);
  });
});

describe("resolveProjectIconPath", () => {
  it("a Windows forward-slash drive root", () => {
    expect(resolveProjectIconPath("E:/work/app", "public/favicon.ico")).toBe(
      "E:/work/app/public/favicon.ico",
    );
  });

  it("a Windows backslash drive root", () => {
    expect(resolveProjectIconPath("E:\\work\\app", "logo.svg")).toBe("E:\\work\\app/logo.svg");
  });

  it("a Windows UNC root", () => {
    expect(resolveProjectIconPath("\\\\wsl.localhost\\Ubuntu\\home\\me\\app", "icon.png")).toBe(
      "\\\\wsl.localhost\\Ubuntu\\home\\me\\app/icon.png",
    );
  });

  it("a Unix absolute root", () => {
    expect(resolveProjectIconPath("/home/me/app", "assets/logo.png")).toBe(
      "/home/me/app/assets/logo.png",
    );
  });

  it("a leading parent-traversal icon", () => {
    expect(resolveProjectIconPath("E:/work/app", "../secret.png")).toBeNull();
  });

  it("a nested parent-traversal icon", () => {
    expect(resolveProjectIconPath("E:/work/app", "sub/../../secret.png")).toBeNull();
  });

  it("an empty icon path", () => {
    expect(resolveProjectIconPath("E:/work/app", "")).toBeNull();
  });

  it("a doubled slash in the icon path", () => {
    expect(resolveProjectIconPath("E:/work/app", "public//favicon.png")).toBeNull();
  });
});

describe("formatLucideProjectIcon", () => {
  it("round-trips a glyph with and without a colour", () => {
    expect(formatLucideProjectIcon("rocket")).toBe("lucide:rocket");
    expect(formatLucideProjectIcon("rocket", "red")).toBe("lucide:rocket:red");
    expect(parseProjectIcon(formatLucideProjectIcon("folder-git", "blue"))).toEqual({
      kind: "lucide",
      name: "folder-git",
      color: "blue",
    });
  });
});

describe("none icon opt-out, data URL validation & wire compatibility", () => {
  it("parses the explicit none opt-out token", () => {
    expect(parseProjectIcon(PROJECT_ICON_NONE)).toEqual({ kind: "none" });
  });

  it("validates safe bounded image data URLs and rejects unsafe or oversized strings", () => {
    expect(isValidProjectIconDataUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isValidProjectIconDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe(true);
    expect(isValidProjectIconDataUrl("javascript:alert(1)")).toBe(false);
    expect(isValidProjectIconDataUrl("https://example.com/icon.png")).toBe(false);
    expect(
      isValidProjectIconDataUrl(
        `data:image/png;base64,${"A".repeat(MAX_PROJECT_ICON_DATA_URL_BYTES)}`,
      ),
    ).toBe(false);
  });

  it("keeps Project schema backward-compatible with pre-upgrade payloads lacking iconDataUrl", () => {
    const legacyPayload = {
      id: "proj-legacy",
      name: "Legacy",
      location: { kind: "posix" as const, path: "/repo" },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const parsed = projectSchema.parse(legacyPayload);
    expect(parsed.iconDataUrl).toBeUndefined();
    const withDataUrl = projectSchema.parse({
      ...legacyPayload,
      iconDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    });
    expect(withDataUrl.iconDataUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  it("derives deterministic tinted monogram initial and palette variant", () => {
    expect(projectMonogramInitial("Pora.code")).toBe("P");
    expect(projectMonogramInitial("  api-gateway")).toBe("A");
    expect(projectMonogramInitial("")).toBe("?");
    expect(projectMonogramVariant("proj-1")).toBe(projectMonogramVariant("proj-1"));
    expect(projectMonogramVariant("")).toBe("gray");
  });
});
