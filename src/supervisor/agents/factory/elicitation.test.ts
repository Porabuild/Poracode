import type { CreateElicitationRequest } from "@agentclientprotocol/sdk/unstable";
import { CreateElicitationRequest as AcpCreateElicitationRequest } from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import { createAcpMapperState } from "../acp/canonicalMapping";
import { AcpSessionRequests } from "../acp/sessionRequests";
import {
  mapFactoryElicitationResponse,
  projectFactoryElicitationPresentation,
} from "./elicitation";

/** Exact-shape Droid 1.30.0 `AskUser` `elicitation/create` payload (single + multi). */
function droidRequest(): CreateElicitationRequest {
  return {
    sessionId: "session-1",
    mode: "form",
    message: "Please answer the following questions",
    requestedSchema: {
      type: "object",
      required: ["question_1", "question_2"],
      properties: {
        question_1: {
          type: "string",
          title: "Library",
          description: "Which library should we use for date formatting?",
          oneOf: [
            { const: "option_0", title: "Library ABC", description: "A lightweight date library." },
            {
              const: "option_1",
              title: "Library BlaBla",
              description: "A batteries-included date library.",
            },
            { const: "other", title: "Other answer" },
          ],
        },
        question_1_other: {
          type: "string",
          title: "Library: Other answer",
          description: "Enter your answer here if you select Other answer.",
        },
        question_2: {
          type: "array",
          title: "Features",
          description: "Which features do you want to enable?",
          items: {
            anyOf: [
              { const: "option_0", title: "Auth handling", description: "Login and sessions." },
              { const: "option_1", title: "Login Page", description: "The sign-in page." },
              { const: "other", title: "Other answer" },
            ],
          },
        },
        question_2_other: {
          type: "string",
          title: "Features: Other answer",
          description: "Enter your answer here if you select Other answer.",
        },
      },
    },
  } as CreateElicitationRequest;
}

function property(request: CreateElicitationRequest, key: string): Record<string, unknown> {
  if (!AcpCreateElicitationRequest.isForm(request)) throw new Error("expected a form");
  const schema = request.requestedSchema.properties?.[key];
  return schema && typeof schema === "object" ? (schema as Record<string, unknown>) : {};
}

function propertiesOf(request: CreateElicitationRequest): Record<string, unknown> {
  if (!AcpCreateElicitationRequest.isForm(request)) throw new Error("expected a form");
  return (request.requestedSchema.properties ?? {}) as Record<string, unknown>;
}

describe("projectFactoryElicitationPresentation", () => {
  it("collapses each <key>/<key>_other pair into one allowCustom field", () => {
    const request = droidRequest();
    const presentation = projectFactoryElicitationPresentation(request);

    expect(presentation).not.toBe(request);
    expect(Object.keys(propertiesOf(presentation))).toEqual(["question_1", "question_2"]);
    expect(property(presentation, "question_1_other")).toEqual({});
    expect(property(presentation, "question_2_other")).toEqual({});

    expect(property(presentation, "question_1").allowCustom).toBe(true);
    expect(property(presentation, "question_1").oneOf).toEqual([
      { const: "option_0", title: "Library ABC", description: "A lightweight date library." },
      {
        const: "option_1",
        title: "Library BlaBla",
        description: "A batteries-included date library.",
      },
    ]);
    expect(property(presentation, "question_1").description).toBe(
      "Which library should we use for date formatting?",
    );
    expect(property(presentation, "question_1").title).toBe("Library");

    expect(property(presentation, "question_2").allowCustom).toBe(true);
    expect(property(presentation, "question_2").items).toEqual({
      anyOf: [
        { const: "option_0", title: "Auth handling", description: "Login and sessions." },
        { const: "option_1", title: "Login Page", description: "The sign-in page." },
      ],
    });
    expect(property(presentation, "question_2").description).toBe(
      "Which features do you want to enable?",
    );

    // Original request is untouched; required list is preserved.
    expect(Object.keys(propertiesOf(request))).toEqual([
      "question_1",
      "question_1_other",
      "question_2",
      "question_2_other",
    ]);
    if (!AcpCreateElicitationRequest.isForm(presentation)) throw new Error("expected a form");
    expect(presentation.requestedSchema.required).toEqual(["question_1", "question_2"]);
  });

  it("matches a companion identified only by its title suffix", () => {
    const request = droidRequest();
    if (!AcpCreateElicitationRequest.isForm(request)) throw new Error("expected a form");
    const props = request.requestedSchema.properties!;
    delete (props.question_1_other as Record<string, unknown>).description;
    const presentation = projectFactoryElicitationPresentation(request);
    expect(Object.keys(propertiesOf(presentation))).toEqual(["question_1", "question_2"]);
  });

  it("leaves non-matching shapes referentially unchanged", () => {
    // URL mode.
    const urlRequest: CreateElicitationRequest = {
      sessionId: "session-1",
      mode: "url",
      message: "Authenticate",
      elicitationId: "elicit-1",
      url: "https://example.com/auth",
    } as CreateElicitationRequest;
    expect(projectFactoryElicitationPresentation(urlRequest)).toBe(urlRequest);

    // Unrelated `_other` field without the companion markers.
    const unrelated = droidRequest();
    if (!AcpCreateElicitationRequest.isForm(unrelated)) throw new Error("expected a form");
    unrelated.requestedSchema.properties!.question_1_other = {
      type: "string",
      title: "Notes",
      description: "Anything else.",
    };
    unrelated.requestedSchema.properties!.question_2_other = {
      type: "string",
      title: "Notes",
      description: "Anything else.",
    };
    expect(projectFactoryElicitationPresentation(unrelated)).toBe(unrelated);

    // Companion field that is required does not match.
    const requiredOther = droidRequest();
    if (!AcpCreateElicitationRequest.isForm(requiredOther)) throw new Error("expected a form");
    requiredOther.requestedSchema.required = [
      ...(requiredOther.requestedSchema.required ?? []),
      "question_1_other",
    ];
    // question_2 still matches, so this one projects; check the required rule in isolation below.
    const onlyRequired = droidRequest();
    if (!AcpCreateElicitationRequest.isForm(onlyRequired)) throw new Error("expected a form");
    onlyRequired.requestedSchema.required = [
      "question_1",
      "question_1_other",
      "question_2",
      "question_2_other",
    ];
    expect(projectFactoryElicitationPresentation(onlyRequired)).toBe(onlyRequired);
    expect(projectFactoryElicitationPresentation(requiredOther)).not.toBe(requiredOther);
    expect(Object.keys(propertiesOf(projectFactoryElicitationPresentation(requiredOther)))).toEqual(
      ["question_1", "question_1_other", "question_2"],
    );

    // No "other" choice on the question itself.
    const noOtherChoice = droidRequest();
    if (!AcpCreateElicitationRequest.isForm(noOtherChoice)) throw new Error("expected a form");
    const q1 = noOtherChoice.requestedSchema.properties!.question_1 as Record<string, unknown>;
    q1.oneOf = (q1.oneOf as unknown[]).filter(
      (entry) => (entry as Record<string, unknown>).const !== "other",
    );
    const q2 = noOtherChoice.requestedSchema.properties!.question_2 as Record<string, unknown>;
    const items = q2.items as Record<string, unknown>;
    items.anyOf = (items.anyOf as unknown[]).filter(
      (entry) => (entry as Record<string, unknown>).const !== "other",
    );
    expect(projectFactoryElicitationPresentation(noOtherChoice)).toBe(noOtherChoice);
  });

  it("handles enum/enumNames choices for single and multi fields", () => {
    const request = {
      sessionId: "session-1",
      mode: "form",
      message: "Pick",
      requestedSchema: {
        type: "object",
        properties: {
          color: {
            type: "string",
            title: "Color",
            enum: ["red", "blue", "other"],
            enumNames: ["Red", "Blue", "Other answer"],
          },
          color_other: {
            type: "string",
            description: "Enter your answer here if you select Other answer.",
          },
          tags: {
            type: "array",
            title: "Tags",
            items: {
              type: "string",
              enum: ["fast", "safe", "other"],
              enumNames: ["Fast", "Safe", "Other answer"],
            },
          },
          tags_other: {
            type: "string",
            title: "Tags: Other answer",
          },
        },
      },
    } as unknown as CreateElicitationRequest;

    const presentation = projectFactoryElicitationPresentation(request);
    expect(Object.keys(propertiesOf(presentation))).toEqual(["color", "tags"]);
    expect(property(presentation, "color").allowCustom).toBe(true);
    expect(property(presentation, "color").enum).toEqual(["red", "blue"]);
    expect(property(presentation, "color").enumNames).toEqual(["Red", "Blue"]);
    expect(property(presentation, "tags").allowCustom).toBe(true);
    expect(property(presentation, "tags").items).toMatchObject({
      enum: ["fast", "safe"],
      enumNames: ["Fast", "Safe"],
    });
  });
});

describe("mapFactoryElicitationResponse", () => {
  const request = droidRequest();

  it("passes preset single-select answers through unchanged in content", () => {
    const mapped = mapFactoryElicitationResponse(
      { action: "accept", content: { question_1: "option_0", question_2: ["option_1"] } },
      request,
    ) as { content: Record<string, unknown> };
    expect(mapped.content).toEqual({ question_1: "option_0", question_2: ["option_1"] });
  });

  it("maps a custom single-select answer to other + companion", () => {
    const mapped = mapFactoryElicitationResponse(
      { action: "accept", content: { question_1: "Moment.js" } },
      request,
    ) as { content: Record<string, unknown> };
    expect(mapped.content).toEqual({ question_1: "other", question_1_other: "Moment.js" });
  });

  it("maps a custom single-select answer that is literally 'other'", () => {
    const mapped = mapFactoryElicitationResponse(
      { action: "accept", content: { question_1: "other" } },
      request,
    ) as { content: Record<string, unknown> };
    expect(mapped.content).toEqual({ question_1: "other", question_1_other: "other" });
  });

  it("leaves an empty single-select answer untouched", () => {
    const mapped = mapFactoryElicitationResponse(
      { action: "accept", content: { question_1: "" } },
      request,
    ) as { content: Record<string, unknown> };
    expect(mapped.content).toEqual({ question_1: "" });
  });

  it("maps preset + custom multi-select answers", () => {
    const mapped = mapFactoryElicitationResponse(
      { action: "accept", content: { question_2: ["option_0", "Dark mode"] } },
      request,
    ) as { content: Record<string, unknown> };
    expect(mapped.content).toEqual({
      question_2: ["option_0", "other"],
      question_2_other: "Dark mode",
    });
  });

  it("joins multiple custom multi-select entries and keeps preset order", () => {
    const mapped = mapFactoryElicitationResponse(
      { action: "accept", content: { question_2: ["Custom A", "option_1", "Custom B"] } },
      request,
    ) as { content: Record<string, unknown> };
    expect(mapped.content).toEqual({
      question_2: ["option_1", "other"],
      question_2_other: "Custom A, Custom B",
    });
  });

  it("drops blank multi-select custom entries without adding the companion", () => {
    const mapped = mapFactoryElicitationResponse(
      { action: "accept", content: { question_2: ["option_0", "   "] } },
      request,
    ) as { content: Record<string, unknown> };
    expect(mapped.content).toEqual({ question_2: ["option_0"] });
  });

  it("passes decline/cancel and malformed responses through referentially", () => {
    const declined = { action: "decline" };
    expect(mapFactoryElicitationResponse(declined, request)).toBe(declined);
    const cancelled = { action: "cancel", content: { question_1: "Moment.js" } };
    expect(mapFactoryElicitationResponse(cancelled, request)).toBe(cancelled);
    expect(mapFactoryElicitationResponse(null, request)).toBeNull();
    const arrayContent = { action: "accept", content: ["Moment.js"] };
    expect(mapFactoryElicitationResponse(arrayContent, request)).toBe(arrayContent);
    const urlRequest: CreateElicitationRequest = {
      sessionId: "session-1",
      mode: "url",
      message: "Authenticate",
      elicitationId: "elicit-1",
      url: "https://example.com/auth",
    } as CreateElicitationRequest;
    const accept = { action: "accept", content: { question_1: "Moment.js" } };
    expect(mapFactoryElicitationResponse(accept, urlRequest)).toBe(accept);
  });
});

describe("AcpSessionRequests end-to-end Factory elicitation", () => {
  it("opens collapsed questions and resolves custom answers back to the companion schema", async () => {
    const emitRuntimeEvents = vi.fn<(events: RuntimeEvent[]) => void>();
    const requests = new AcpSessionRequests({
      threadId: "thread-1",
      getPermissionContext: () => ({ config: undefined, availableModeIds: [] }),
      ensureMapperState: () => createAcpMapperState("thread-1"),
      emitRuntimeEvents,
      setRequestAttention:
        vi.fn<(attention: "needs_approval" | "needs_reply" | "working") => void>(),
      createRequestId: (kind, seq) => `acp-${kind}-${seq}`,
      projectElicitationPresentation: projectFactoryElicitationPresentation,
      mapElicitationResponse: mapFactoryElicitationResponse,
    });

    const pending = requests.createElicitation(droidRequest());
    const opened = emitRuntimeEvents.mock.calls
      .flatMap(([batch]) => batch)
      .find((event) => event.type === "request.opened") as
      | {
          requestId?: string;
          payload?: { details?: { acpElicitation?: CreateElicitationRequest } };
        }
      | undefined;
    expect(opened?.requestId).toBe("acp-elicit-0");

    const presented = opened?.payload?.details?.acpElicitation ?? droidRequest();
    expect(Object.keys(propertiesOf(presented))).toEqual(["question_1", "question_2"]);
    expect(property(presented, "question_1").allowCustom).toBe(true);
    expect(property(presented, "question_2").allowCustom).toBe(true);
    expect(property(presented, "question_1").oneOf).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ const: "other" })]),
    );

    emitRuntimeEvents.mockClear();
    expect(
      requests.resolve("acp-elicit-0", {
        action: "accept",
        content: { question_1: "Moment.js", question_2: ["option_0", "Dark mode"] },
      }),
    ).toBe(true);

    await expect(pending).resolves.toEqual({
      action: "accept",
      content: {
        question_1: "other",
        question_1_other: "Moment.js",
        question_2: ["option_0", "other"],
        question_2_other: "Dark mode",
      },
    });

    const events = emitRuntimeEvents.mock.calls.flatMap(([batch]) => batch);
    const answerEvent = events.find(
      (event) => event.type === "item.started" && event.itemType === "question_answer",
    ) as { payload?: { questions?: unknown } } | undefined;
    expect(answerEvent?.payload?.questions).toEqual([
      {
        header: "Library",
        question: "Which library should we use for date formatting?",
        selected: [],
        customAnswer: "Moment.js",
      },
      {
        header: "Features",
        question: "Which features do you want to enable?",
        selected: [{ label: "Auth handling", description: "Login and sessions." }],
        customAnswer: "Dark mode",
      },
    ]);
  });
});
