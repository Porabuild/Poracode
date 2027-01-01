import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import { logAdapterError } from "./diagnostics";

describe("adapter diagnostics", () => {
  test("logs sanitized inputs and RemoteClientError details under the TUI home", async () => {
    const home = await mkdtemp(join(tmpdir(), "poracode-tui-adapter-log-"));
    try {
      await logAdapterError({
        home,
        method: "POST",
        route: "/api/session/ses-private/prompt",
        input: {
          pairingUrl: "http://127.0.0.1:49152/#token=pairing-secret",
          access_token: "access-secret",
          prompt: "x".repeat(250),
        },
        error: new RemoteClientError("echoed-prompt token=error-secret", 500, "host_error", {
          responseEvidence: { authorization: "Bearer response-secret" },
        }),
      });
      const log = await readFile(join(home, "log", "adapter.log"), "utf8");
      expect(log).toContain('"route":"/api/session/:id/prompt"');
      expect(log).toContain('"status":500');
      expect(log).toContain('"code":"host_error"');
      expect(log).toContain('"length":250');
      expect(log).not.toContain("preview");
      expect(log).not.toContain("xxxxxxxx");
      expect(log).not.toContain("pairing-secret");
      expect(log).not.toContain("access-secret");
      expect(log).not.toContain("error-secret");
      expect(log).not.toContain("echoed-prompt");
      expect(log).not.toContain("response-secret");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

test("diagnostics sanitize ordinary host evidence and omit all prompt and shell bodies", async () => {
  const home = await mkdtemp(join(tmpdir(), "adapter-redaction-"));
  try {
    for (const action of ["read", "command", "shell"])
      await logAdapterError({
        home,
        method: "POST",
        route: "/api/session/ses-1/" + action,
        input: Object.fromEntries(
          [
            "prompt",
            "text",
            "command",
            "input",
            "output",
            "data",
            "content",
            "image",
            "payload",
            "files",
          ].map((k) => [k, "private-" + k]),
        ),
        error: new RemoteClientError(
          "failure https://private.test password=private-error",
          503,
          "unavailable",
          {
            responseEvidence: {
              summary: "visible https://private.test",
              authorization: "private-bearer",
              text: "private-response",
            },
          },
        ),
      });
    const log = await readFile(join(home, "log", "adapter.log"), "utf8");
    expect(log).not.toContain("private");
    const [read, ...sensitive] = log
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(read.error.message).toContain("failure <redacted-url>");
    expect(read.error.remote.details).toMatchObject({
      summary: "visible <redacted-url>",
      authorization: "[redacted]",
      text: { length: 16 },
    });
    expect(sensitive).toHaveLength(2);
    for (const entry of sensitive)
      expect(entry.error).toMatchObject({
        message: "[redacted]",
        stack: "",
        remote: { details: "[redacted]" },
      });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
