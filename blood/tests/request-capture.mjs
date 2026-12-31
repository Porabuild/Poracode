import assert from "node:assert/strict";

// Feed each real client the same ephemeral host event. No provider is run and
// the capture driver never chooses any permission or sends a real answer.
export const requestScenes = [
  "request-approval",
  "request-questions",
  "request-form",
  "request-plan",
  "request-review",
];
export const requestScene = (scene) => requestScenes.includes(scene);

const sample = "smoke-fork-source";
const choice = (optionId, label, description) => ({
  optionId,
  label,
  ...(description ? { description } : {}),
});

export function requestEvent(scene, threadId = sample) {
  assert.ok(requestScene(scene));
  const request = {
    type: "request.opened",
    threadId,
    requestId: "visual-" + scene,
    requestType: "tool_user_input",
  };
  if (scene === "request-approval") {
    return {
      ...request,
      requestType: "command_execution_approval",
      payload: {
        summary: "Run the workspace checks?",
        details: {
          toolName: "Shell",
          input: { command: "bun run check:changed" },
          decisionReason: "Requires permission to run local commands",
        },
        options: [
          choice("allow-once", "Allow once", "Run this command only"),
          choice("allow-session", "Allow for session", "Remember until the end of this session"),
          choice("deny", "Deny"),
        ],
      },
    };
  }
  if (scene === "request-questions") {
    return {
      ...request,
      payload: {
        summary: "Release review",
        details: {
          userInputForm: {
            questions: [
              {
                id: "target",
                header: "Audience",
                question: "Who will use the preview?",
                options: [
                  choice("team", "My team", "Limit access to the project members."),
                  choice("public", "Everyone", "Publish a read-only link."),
                ],
                allowCustom: true,
              },
              { id: "name", header: "Title", question: "What should the preview be called?" },
            ],
          },
        },
      },
    };
  }
  if (scene === "request-form") {
    return {
      ...request,
      payload: {
        summary: "Configure checks",
        details: {
          acpElicitation: {
            mode: "form",
            message: "Configure validation for the preview",
            agentName: "Review helper",
            requestedSchema: {
              type: "object",
              required: ["checks"],
              properties: {
                checks: {
                  title: "Checks",
                  description: "Which checks should run before publication?",
                  type: "array",
                  minItems: 1,
                  items: {
                    anyOf: [
                      { const: "types", title: "Type checking" },
                      { const: "tests", title: "Unit tests" },
                    ],
                  },
                },
                retries: { title: "Retries", type: "integer", minimum: 0, maximum: 3 },
              },
            },
          },
        },
      },
    };
  }
  return {
    ...request,
    payload: {
      summary: "Proposed plan",
      options: [choice("default", "Approve plan"), choice("revise", "Keep planning")],
      details: {
        toolName: "ExitPlanMode",
        input: {
          plan: [
            "# Preserve the active draft",
            "",
            "- Keep the selected worktree.",
            "- Update the editor when switching threads.",
            "",
            "## Validation",
            "",
            "Run the focused checks and compare both layouts.",
          ].join("\n"),
        },
      },
    },
  };
}

export const resolveEvent = (event) => ({
  type: "request.resolved",
  threadId: event.threadId,
  requestId: event.requestId,
  outcome: "declined",
});

// Keep real host ordering, adding sequence space only in this page's
// private, non-reconnecting test socket. Fail the fixture on reconnect.
export async function requestStream(page) {
  let stream;
  let seq = -1;
  let extra = 0;
  let replaced = false;
  await page.routeWebSocket("**/ws?*", (socket) => {
    if (stream) replaced = true;
    stream = socket;
    const server = socket.connectToServer();
    server.onMessage((data) => {
      if (typeof data !== "string") return socket.send(data);
      const packet = JSON.parse(data);
      if (packet.type === "ready" || packet.type === "event") {
        assert.ok(Number.isSafeInteger(packet.seq));
        packet.seq += extra;
        seq = Math.max(seq, packet.seq);
        return socket.send(JSON.stringify(packet));
      }
      socket.send(data);
    });
  });
  return (event) => {
    assert.ok(!replaced && stream && seq >= 0, "a live isolated test socket is required");
    extra++;
    stream.send(
      JSON.stringify({
        type: "event",
        seq: ++seq,
        event: { type: "thread-runtime-event", threadId: event.threadId, event },
      }),
    );
  };
}

export async function desktopPrompt(page, scene, close = false) {
  const request = requestEvent(scene);
  if (close && scene === "request-review") await page.keyboard.press("Escape");
  await page.evaluate(
    (event) => {
      const store = window.__poracodeDev.stores.app.getState();
      if (!store.threads.some((t) => t.id === event.threadId && t.title === "Fork smoke source"))
        throw Error("The private sample conversation is required");
      store.applyRuntimeEvent(event.threadId, event);
    },
    close ? resolveEvent(request) : request,
  );
}

export async function promptReady(page, scene, press) {
  const label =
    scene === "request-approval"
      ? "Allow once"
      : scene === "request-plan" || scene === "request-review"
        ? "Review plan"
        : "Decline";
  const target = page.getByRole("button", { name: label, exact: true }).first();
  await target.waitFor({ timeout: 7000 });
  if (scene === "request-review") {
    await press(page, target);
    await page
      .getByRole("button", { name: "Request revision", exact: true })
      .first()
      .waitFor({ timeout: 7000 });
  }
}
