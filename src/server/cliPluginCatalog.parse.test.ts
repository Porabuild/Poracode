import { describe, expect, it } from "vitest";
import { parsePluginCatalogCli } from "./cliPluginCatalog";

describe("parsePluginCatalogCli", () => {
  it("install with no catalog or entry", () => {
    expect(() => parsePluginCatalogCli(["plugins", "install", "name"])).toThrow(
      expect.objectContaining({
        name: "Error",
        message: "Use plugins inspect|install|update <catalog-uuid> <entry-name>.",
      }),
    );
  });
});
