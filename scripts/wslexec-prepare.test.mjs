import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  invalidateStaleWslexecStage,
  validateWslexecHello,
  writeWslexecManifest,
  wslexecStageIsCurrent,
} from "./lib/wslexec-prepare.mjs";

const temps = [];
function stageDir() {
  const root = mkdtempSync(join(tmpdir(), "wslexec-prepare-"));
  temps.push(root);
  return root;
}
afterEach(() => {
  for (const root of temps.splice(0)) rmSync(root, { recursive: true, force: true });
});

void describe("wslexec staged capability freshness", () => {
  void it("invalidates legacy or altered stage binaries instead of preserving stale helpers", () => {
    const root = stageDir();
    for (const id of ["linux-x64", "linux-arm64"]) {
      mkdirSync(join(root, id), { recursive: true });
      writeFileSync(join(root, id, "poracode-wslexec"), `legacy-${id}`);
    }
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({ helper: "poracode-wslexec", protocolVersion: 1 }),
    );
    assert.equal(invalidateStaleWslexecStage(root, 1, "source-sha"), true);
    assert.equal(wslexecStageIsCurrent(root, 1, "source-sha"), false);

    for (const id of ["linux-x64", "linux-arm64"])
      writeFileSync(join(root, id, "poracode-wslexec"), `fresh-${id}`);
    writeWslexecManifest(root, 1, "source-sha");
    assert.equal(wslexecStageIsCurrent(root, 1, "source-sha"), true);
    writeFileSync(join(root, "linux-arm64", "poracode-wslexec"), "replaced artifact");
    assert.equal(wslexecStageIsCurrent(root, 1, "source-sha"), false);
  });

  void it("requires all new WSL execution and shared hook capabilities", () => {
    const capabilities = ["commands-v1", "watch-v1", "bridge-v1", "shared-hook-contract-v1"];
    assert.equal(
      validateWslexecHello(
        { helper: "poracode-wslexec", protocolVersion: 1, capabilities },
        1,
      ),
      true,
    );
    assert.equal(
      validateWslexecHello(
        { helper: "poracode-wslexec", protocolVersion: 1, capabilities: ["watch-v1"] },
        1,
      ),
      false,
    );
  });
});
