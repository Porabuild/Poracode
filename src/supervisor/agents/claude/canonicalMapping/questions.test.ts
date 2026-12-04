import { describe, expect, it } from "vitest";
import {
  buildClaudeQuestionAnswerEvents,
  mapClaudeQuestionRequest,
  parseClaudeQuestions,
} from "./questions";

describe("parseClaudeQuestions", () => {
  it("a single multi-select question", () => {
    expect(
      parseClaudeQuestions({
        questions: [
          {
            question: "Choose one",
            header: "Choice",
            multiSelect: true,
            options: [{ label: "A", description: "Alpha" }],
          },
        ],
      }),
    ).toEqual([
      {
        question: "Choose one",
        header: "Choice",
        options: [{ optionId: "A", label: "A", description: "Alpha" }],
        multiSelect: true,
      },
    ]);
  });

  it("an explicit option id", () => {
    expect(
      parseClaudeQuestions({
        questions: [
          {
            question: "Which scope?",
            header: "Scope",
            options: [{ optionId: "scope-a", label: "Scope A", description: "Minimal split." }],
          },
        ],
      }),
    ).toEqual([
      {
        question: "Which scope?",
        header: "Scope",
        options: [{ optionId: "scope-a", label: "Scope A", description: "Minimal split." }],
        multiSelect: false,
      },
    ]);
  });

  it("two structured questions", () => {
    expect(
      parseClaudeQuestions({
        questions: [
          {
            question: "Which split scope should I execute?",
            header: "Scope",
            options: [
              {
                optionId: "Scope A: minimal",
                label: "Scope A: minimal",
                description: "Add the runtime package only.",
              },
            ],
          },
          {
            question: "Should I run validation after each phase?",
            header: "Validation cadence",
            options: [{ optionId: "After each phase", label: "After each phase" }],
          },
        ],
      }),
    ).toEqual([
      {
        question: "Which split scope should I execute?",
        header: "Scope",
        options: [
          {
            optionId: "Scope A: minimal",
            label: "Scope A: minimal",
            description: "Add the runtime package only.",
          },
        ],
        multiSelect: false,
      },
      {
        question: "Should I run validation after each phase?",
        header: "Validation cadence",
        options: [{ optionId: "After each phase", label: "After each phase" }],
        multiSelect: false,
      },
    ]);
  });

  it("two options with descriptions", () => {
    expect(
      parseClaudeQuestions({
        questions: [
          {
            question: "How wide should the scope be?",
            header: "Scope",
            options: [
              { label: "Replace nvm walk", description: "Tool-agnostic capture." },
              { label: "Keep fallback", description: "Static fallback." },
            ],
          },
        ],
      }),
    ).toEqual([
      {
        question: "How wide should the scope be?",
        header: "Scope",
        options: [
          {
            optionId: "Replace nvm walk",
            label: "Replace nvm walk",
            description: "Tool-agnostic capture.",
          },
          { optionId: "Keep fallback", label: "Keep fallback", description: "Static fallback." },
        ],
        multiSelect: false,
      },
    ]);
  });

  it("three multi-select options in order", () => {
    expect(
      parseClaudeQuestions({
        questions: [
          {
            question: "Pick categories",
            header: "Cats",
            multiSelect: true,
            options: [{ label: "A" }, { label: "B" }, { label: "C" }],
          },
        ],
      }),
    ).toEqual([
      {
        question: "Pick categories",
        header: "Cats",
        options: [
          { optionId: "A", label: "A" },
          { optionId: "B", label: "B" },
          { optionId: "C", label: "C" },
        ],
        multiSelect: true,
      },
    ]);
  });

  it("an explicit option id without a description", () => {
    expect(
      parseClaudeQuestions({
        questions: [
          {
            question: "Which scope?",
            header: "Scope",
            options: [{ optionId: "scope-a", label: "Scope A" }],
          },
        ],
      }),
    ).toEqual([
      {
        question: "Which scope?",
        header: "Scope",
        options: [{ optionId: "scope-a", label: "Scope A" }],
        multiSelect: false,
      },
    ]);
  });

  it("an option with only a label", () => {
    expect(
      parseClaudeQuestions({
        questions: [
          {
            question: "Q?",
            header: "Q",
            options: [{ label: "A" }],
          },
        ],
      }),
    ).toEqual([
      {
        question: "Q?",
        header: "Q",
        options: [{ optionId: "A", label: "A" }],
        multiSelect: false,
      },
    ]);
  });
});

describe("mapClaudeQuestionRequest", () => {
  it("a single multi-select question", () => {
    expect(
      mapClaudeQuestionRequest({
        threadId: "thread-1",
        requestId: "q-1",
        questions: [
          {
            question: "Choose one",
            header: "Choice",
            options: [{ optionId: "A", label: "A", description: "Alpha" }],
            multiSelect: true,
          },
        ],
      }),
    ).toEqual({
      type: "request.opened",
      threadId: "thread-1",
      requestId: "q-1",
      requestType: "tool_user_input",
      payload: {
        summary: "Choose one",
        details: {
          questions: [
            {
              question: "Choose one",
              header: "Choice",
              options: [{ optionId: "A", label: "A", description: "Alpha" }],
              multiSelect: true,
            },
          ],
          userInputForm: {
            questions: [
              {
                question: "Choose one",
                header: "Choice",
                options: [{ optionId: "A", label: "A", description: "Alpha" }],
                multiSelect: true,
              },
            ],
          },
        },
        options: [{ optionId: "A", label: "A", description: "Alpha" }],
        multiSelect: true,
      },
    });
  });

  it("two structured questions", () => {
    expect(
      mapClaudeQuestionRequest({
        threadId: "thread-1",
        requestId: "q-2",
        questions: [
          {
            question: "Which split scope should I execute?",
            header: "Scope",
            options: [
              {
                optionId: "Scope A: minimal",
                label: "Scope A: minimal",
                description: "Add the runtime package only.",
              },
            ],
            multiSelect: false,
          },
          {
            question: "Should I run validation after each phase?",
            header: "Validation cadence",
            options: [{ optionId: "After each phase", label: "After each phase" }],
            multiSelect: false,
          },
        ],
      }),
    ).toEqual({
      type: "request.opened",
      threadId: "thread-1",
      requestId: "q-2",
      requestType: "tool_user_input",
      payload: {
        summary: "Which split scope should I execute?",
        details: {
          questions: [
            {
              question: "Which split scope should I execute?",
              header: "Scope",
              options: [
                {
                  optionId: "Scope A: minimal",
                  label: "Scope A: minimal",
                  description: "Add the runtime package only.",
                },
              ],
              multiSelect: false,
            },
            {
              question: "Should I run validation after each phase?",
              header: "Validation cadence",
              options: [{ optionId: "After each phase", label: "After each phase" }],
              multiSelect: false,
            },
          ],
          userInputForm: {
            questions: [
              {
                question: "Which split scope should I execute?",
                header: "Scope",
                options: [
                  {
                    optionId: "Scope A: minimal",
                    label: "Scope A: minimal",
                    description: "Add the runtime package only.",
                  },
                ],
                multiSelect: false,
              },
              {
                question: "Should I run validation after each phase?",
                header: "Validation cadence",
                options: [{ optionId: "After each phase", label: "After each phase" }],
                multiSelect: false,
              },
            ],
          },
        },
      },
    });
  });
});

describe("buildClaudeQuestionAnswerEvents", () => {
  it("a single selected option with help text", () => {
    expect(
      buildClaudeQuestionAnswerEvents({
        threadId: "thread-1",
        itemId: "question-answer-1",
        answers: { "How wide should the scope be?": "Replace nvm walk" },
        questions: [
          {
            question: "How wide should the scope be?",
            header: "Scope",
            options: [
              {
                optionId: "Replace nvm walk",
                label: "Replace nvm walk",
                description: "Tool-agnostic capture.",
              },
              {
                optionId: "Keep fallback",
                label: "Keep fallback",
                description: "Static fallback.",
              },
            ],
            multiSelect: false,
          },
        ],
      }),
    ).toEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "question-answer-1",
        itemType: "question_answer",
        payload: {
          questions: [
            {
              header: "Scope",
              question: "How wide should the scope be?",
              selected: [{ label: "Replace nvm walk", description: "Tool-agnostic capture." }],
            },
          ],
        },
      },
      { type: "item.completed", threadId: "thread-1", itemId: "question-answer-1" },
    ]);
  });

  it("two selected options", () => {
    expect(
      buildClaudeQuestionAnswerEvents({
        threadId: "thread-1",
        itemId: "question-answer-2",
        answers: { "Pick categories": ["A", "C"] },
        questions: [
          {
            question: "Pick categories",
            header: "Cats",
            options: [
              { optionId: "A", label: "A" },
              { optionId: "B", label: "B" },
              { optionId: "C", label: "C" },
            ],
            multiSelect: true,
          },
        ],
      }),
    ).toEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "question-answer-2",
        itemType: "question_answer",
        payload: {
          questions: [
            {
              header: "Cats",
              question: "Pick categories",
              selected: [{ label: "A" }, { label: "C" }],
            },
          ],
        },
      },
      { type: "item.completed", threadId: "thread-1", itemId: "question-answer-2" },
    ]);
  });

  it("a structured answer carrying an id", () => {
    expect(
      buildClaudeQuestionAnswerEvents({
        threadId: "thread-1",
        itemId: "question-answer-4",
        answers: { "Which scope?": { answers: ["scope-a"] } },
        questions: [
          {
            question: "Which scope?",
            header: "Scope",
            options: [{ optionId: "scope-a", label: "Scope A" }],
            multiSelect: false,
          },
        ],
      }),
    ).toEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "question-answer-4",
        itemType: "question_answer",
        payload: {
          questions: [
            { header: "Scope", question: "Which scope?", selected: [{ label: "Scope A" }] },
          ],
        },
      },
      { type: "item.completed", threadId: "thread-1", itemId: "question-answer-4" },
    ]);
  });

  it("an unmatched freeform answer", () => {
    expect(
      buildClaudeQuestionAnswerEvents({
        threadId: "thread-1",
        itemId: "question-answer-5",
        answers: { "Which scope?": "Just rip out the old auth middleware" },
        questions: [
          {
            question: "Which scope?",
            header: "Scope",
            options: [{ optionId: "scope-a", label: "Scope A" }],
            multiSelect: false,
          },
        ],
      }),
    ).toEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "question-answer-5",
        itemType: "question_answer",
        payload: {
          questions: [
            {
              header: "Scope",
              question: "Which scope?",
              selected: [],
              customAnswer: "Just rip out the old auth middleware",
            },
          ],
        },
      },
      { type: "item.completed", threadId: "thread-1", itemId: "question-answer-5" },
    ]);
  });

  it("an empty answers map", () => {
    expect(
      buildClaudeQuestionAnswerEvents({
        threadId: "thread-1",
        itemId: "question-answer-3",
        answers: {},
        questions: [
          {
            question: "Q?",
            header: "Q",
            options: [{ optionId: "A", label: "A" }],
            multiSelect: false,
          },
        ],
      }),
    ).toEqual([]);
  });
});
