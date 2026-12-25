import { describe, expect, it, vi } from "vitest";
import {
  attachErrorDetails,
  friendlyError,
  friendlyErrorWithDetail,
  isPullDirtyWorktreeError,
  localizeHostMessage,
  msg,
  setMessageResolver,
  type MessageResolver,
} from "./messages";
import { RemoteClientError } from "./remote/clientErrors";

describe("friendlyErrorWithDetail", () => {
  it("localizes controlled execution refusal after string-only IPC delivery", () => {
    setMessageResolver((key) =>
      key === "thread.execution.owned" ? "Otro cliente está ejecutando este hilo." : undefined,
    );
    try {
      expect(
        friendlyError(
          new Error(
            "Error invoking remote method 'sendThreadInput': Error: Another client is running this thread. Stop that run before replacing the thread or sending more input.",
          ),
        ),
      ).toBe("Otro cliente está ejecutando este hilo.");
    } finally {
      setMessageResolver(undefined);
    }
  });
  it("localizes unsupported model options after source-language IPC serialization", () => {
    setMessageResolver((key) =>
      key === "modelSelection.unsupportedOptions" ? "Elige otras opciones de modelo." : undefined,
    );
    try {
      expect(
        friendlyError(
          new Error(
            "Error invoking remote method 'generatePrSummary': Error: This agent does not support the selected model options. Choose different options and try again.",
          ),
        ),
      ).toBe("Elige otras opciones de modelo.");
    } finally {
      setMessageResolver(undefined);
    }
  });

  it("localizes static source-language messages received over IPC", () => {
    setMessageResolver((key) =>
      key === "voice.connectionFailed" ? "La conexión de voz falló." : undefined,
    );
    try {
      expect(
        friendlyError(
          new Error(
            "Error invoking remote method 'connectThreadVoice': Error: The voice connection failed. Try again.",
          ),
        ),
      ).toBe("La conexión de voz falló.");
    } finally {
      setMessageResolver(undefined);
    }
  });
  it("localizes a named profile dependency refusal across the string IPC channel", () => {
    setMessageResolver((key, params) =>
      key === "profile.dependencyUnavailable"
        ? `Perfil ${params?.profile}: cuenta ${params?.dependency}`
        : undefined,
    );
    try {
      expect(
        friendlyError(
          new Error(
            'Profile "Work" needs account owner "Owner". Reassign its account before changing or removing the owner.',
          ),
        ),
      ).toBe("Perfil Work: cuenta Owner");
    } finally {
      setMessageResolver(undefined);
    }
  });

  it("returns the raw message and no details for plain errors", () => {
    const result = friendlyErrorWithDetail(new Error("something broke"));
    expect(result).toEqual({ summary: "something broke", details: "" });
  });

  it("strips the Electron IPC wrapper prefix", () => {
    const wrapped = new Error("Error invoking remote method 'gitCommit': Error: real message");
    expect(friendlyError(wrapped)).toBe("real message");
  });

  it("strips the IPC wrapper for a non-Error class such as undici's TypeError", () => {
    const wrapped = new Error(
      "Error invoking remote method 'poracode:remote-http-request': TypeError: fetch failed",
    );
    expect(friendlyError(wrapped)).toBe(
      "Can't reach the remote server. Check that it is online, then reconnect it.",
    );
  });

  it("maps transport-level failures to the unreachable-server message", () => {
    expect(friendlyError(new Error("connect ECONNREFUSED 127.0.0.1:39001"))).toBe(
      "Can't reach the remote server. Check that it is online, then reconnect it.",
    );
    expect(friendlyError(new TypeError("Failed to fetch"))).toBe(
      "Can't reach the remote server. Check that it is online, then reconnect it.",
    );
  });

  it("splits an attached details block out of the message", () => {
    const composed = attachErrorDetails("Git commit failed: stuff", "stderr line 1\nstderr line 2");
    const result = friendlyErrorWithDetail(new Error(composed));
    expect(composed).toBe("Git commit failed: stuff\0__LC_DETAILS__\0stderr line 1\nstderr line 2");
    expect(result).toEqual({
      summary: "Git commit failed: stuff",
      details: "stderr line 1\nstderr line 2",
    });
  });

  it("classifies husky output as a pre-commit hook failure", () => {
    const stderr = [
      "running pre-commit",
      "husky - pre-commit hook exited with code 1 (error)",
    ].join("\n");
    const composed = attachErrorDetails("Git commit failed: ...", stderr);
    const result = friendlyErrorWithDetail(new Error(composed));
    expect(result).toEqual({
      summary: "Pre-commit hook failed",
      details: "running pre-commit\nhusky - pre-commit hook exited with code 1 (error)",
    });
  });

  it("classifies bash hook noise based on .husky/ paths in stderr", () => {
    const stderr = [
      "/bin/bash: line 1: setSportsMaxSignals: command not found",
      ".husky/pre-commit: line 7: unexpected token",
    ].join("\n");
    const composed = attachErrorDetails("Git commit failed: bash exited 2", stderr);
    const result = friendlyErrorWithDetail(new Error(composed));
    expect(result).toEqual({
      summary: "Pre-commit hook failed",
      details:
        "/bin/bash: line 1: setSportsMaxSignals: command not found\n.husky/pre-commit: line 7: unexpected token",
    });
  });

  it("does not treat unrelated git errors as hook failures", () => {
    const composed = attachErrorDetails(
      "Git commit failed: nothing to commit, working tree clean",
      "",
    );
    const result = friendlyErrorWithDetail(new Error(composed));
    expect(composed).toBe("Git commit failed: nothing to commit, working tree clean");
    expect(result).toEqual({
      summary: "Git commit failed: nothing to commit, working tree clean",
      details: "",
    });
  });

  it("maps remote server error codes to shared messages", () => {
    const error = Object.assign(new Error("A project path may not contain traversal segments."), {
      code: "invalid_project_path",
    });
    expect(friendlyErrorWithDetail(error)).toEqual({
      summary: "Enter a valid absolute project path.",
      details: "A project path may not contain traversal segments.",
    });
  });

  it.each([
    ["overloaded", 429, "Too many active remote requests for this window."],
    ["principal_busy", 429, "This paired client has too much work in flight; retry shortly."],
    ["host_busy", 503, "The host is busy with other requests; retry shortly."],
    [
      "settings_overloaded",
      429,
      "Settings update was refused by the settings authority (queue full); retry later.",
    ],
  ])("maps %s admission refusals to the localized busy message", (code, status, message) => {
    const error = new RemoteClientError(message, status, code);
    expect(friendlyErrorWithDetail(error)).toEqual({
      summary: "Too many remote requests are in progress. Try again in a moment.",
      details: message,
    });
    setMessageResolver((key) =>
      key === "remote.server.busy" ? "Hay demasiadas solicitudes remotas en curso." : undefined,
    );
    try {
      expect(friendlyError(error)).toBe("Hay demasiadas solicitudes remotas en curso.");
    } finally {
      setMessageResolver(undefined);
    }
  });

  it("maps worktree concurrency conflicts to a shared message", () => {
    const error = Object.assign(new Error("stale worktree thread list"), {
      code: "worktree_threads_changed",
    });
    expect(friendlyError(error)).toBe(
      "The threads linked to this worktree changed. Refresh and try again.",
    );
  });

  it.each([
    {
      code: "thread_transfer_too_large",
      key: "thread.transferTooLarge",
      params: { size: "600 MB" },
      expectedCall: ["thread.transferTooLarge", { size: "600 MB" }],
      localized: "Los cambios son demasiado grandes para moverlos (600 MB).",
    },
    {
      code: "thread_transfer_failed",
      key: "thread.transferBranchUnavailable",
      params: { branch: "feat" },
      expectedCall: ["thread.transferBranchUnavailable", { branch: "feat" }],
      localized: "No queda un nombre de rama disponible para feat.",
    },
  ] as const)(
    "re-localizes $code from the English the host sent",
    ({ code, key, params, expectedCall, localized }) => {
      // Generate the English exactly as the host does, before installing a renderer resolver.
      const error = Object.assign(new Error(msg(key, { ...params })), { code });
      const resolve = vi.fn<MessageResolver>(() => localized);
      setMessageResolver(resolve);
      try {
        expect(friendlyError(error)).toBe(localized);
        expect(resolve.mock.calls).toEqual([expectedCall]);
      } finally {
        setMessageResolver(undefined);
      }
    },
  );

  it.each([
    "thread_transfer_mismatch",
    "thread_transfer_out_of_order",
    "thread_transfer_incomplete",
    "thread_transfer_chunk_too_large",
  ])("maps %s to the package-invalid message", (code) => {
    const error = Object.assign(new Error("wire detail"), { code });
    expect(friendlyError(error)).toBe("The moved thread could not be read. Start the move again.");
  });

  it("maps helper bootstrap failures to shared messages", () => {
    expect(friendlyError(new Error("Poracode Helper probe returned HTTP 503."))).toBe(
      "Poracode Helper is not ready yet (HTTP 503).",
    );
    expect(
      friendlyError(new Error("Poracode SSH requires Node 24.10 or newer on the remote host.")),
    ).toBe(
      "Poracode Helper failed to start. Check that Node 24.10 or newer and npm are installed on the remote machine.",
    );
  });

  it("preserves the path when mapping SSH runtime manifest failures", () => {
    const error = new Error(
      "Poracode SSH runtime manifest is missing or invalid: C:\\Poracode\\server.ssh-runtime-manifest.json",
    );
    expect(friendlyError(error)).toBe(
      "Poracode SSH runtime manifest is missing or invalid: C:\\Poracode\\server.ssh-runtime-manifest.json",
    );

    const resolve = vi.fn<MessageResolver>(
      (_, params) => `Manifiesto SSH no válido: ${params?.path}`,
    );
    setMessageResolver(resolve);
    try {
      expect(friendlyError(error)).toBe(
        "Manifiesto SSH no válido: C:\\Poracode\\server.ssh-runtime-manifest.json",
      );
      expect(resolve.mock.calls).toEqual([
        ["ssh.runtimeManifest.invalid", { path: "C:\\Poracode\\server.ssh-runtime-manifest.json" }],
      ]);
    } finally {
      setMessageResolver(undefined);
    }
  });

  it("maps dirty remote pulls to the pull-specific stash message", () => {
    const error = new Error(
      "Git pull failed: Command failed: git pull --no-rebase origin\nYour local changes would be overwritten by merge",
    );

    expect(friendlyError(error)).toBe(
      "Local changes need to be stashed before pulling from origin",
    );
    expect(isPullDirtyWorktreeError(error)).toBe(true);
  });

  it("keeps branch-switch errors on the branch-switch message", () => {
    const error = new Error(
      "Git switch failed: Your local changes would be overwritten by checkout",
    );

    expect(friendlyError(error)).toBe(
      "Cannot switch branches — commit or stash your changes first",
    );
    expect(isPullDirtyWorktreeError(error)).toBe(false);
  });
});

describe("SDK sign-in refusals", () => {
  const spanish: MessageResolver = (key, params) => {
    if (key === "supervisor.sdkProfileKeyRequired") return `Falta ${params?.variable}.`;
    if (key === "cursor.apiKeyRequired") return "Falta la clave de API.";
    return undefined;
  };

  it("localizes the host's refusal of a profile without a key", () => {
    const refusal = "The selected SDK profile requires CURSOR_API_KEY.";
    expect(localizeHostMessage(refusal, spanish)).toBe("Falta CURSOR_API_KEY.");
    setMessageResolver(spanish);
    try {
      expect(friendlyError(new Error(refusal))).toBe("Falta CURSOR_API_KEY.");
    } finally {
      setMessageResolver(undefined);
    }
  });

  it("localizes the notice of an agent version that takes no MCP servers", () => {
    const notice =
      "This Muse version cannot use MCP servers, so this chat started without them: docs, poracode.";
    const resolve: MessageResolver = (key, params) =>
      key === "supervisor.mcpUnsupportedByVersion"
        ? `${params?.agent}: ${params?.servers}`
        : undefined;
    expect(localizeHostMessage(notice, resolve)).toBe("Muse: docs, poracode");
  });

  it("localizes the SDK's own missing-key error and keeps other text", () => {
    expect(
      localizeHostMessage(
        "The Grok Build SDK requires an API key. Configure it in Poracode or set CURSOR_API_KEY.",
        spanish,
      ),
    ).toBe("Falta la clave de API.");
    expect(localizeHostMessage("Model overloaded.", spanish)).toBe("Model overloaded.");
  });
});
