import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { AppProvider } from "@/renderer/components/ui/provider";
import { DeferredItemMarkdownInner } from "@/renderer/deferredFeatures";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { ToolCall } from "./ToolCall";

describe("ToolCall — Claude View (Read) rich rendering", () => {
  it("renders the rich file body directly without args/result labels", async () => {
    const item: RuntimeChatItem = {
      id: "toolu_read",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Read",
        kind: "read",
        status: "success",
        args: { file_path: "src/renderer/hooks/useGitRefresh.ts" },
        result: ['1: import { useEffect } from "react";', "2: export const x = 1;"].join("\n"),
      },
      streams: {},
    };

    render(
      <AppProvider>
        <ToolCall item={item} />
      </AppProvider>,
    );

    fireEvent.click(getDisclosureTrigger());

    const resultViewport = await waitFor(() => {
      const viewport = findRichViewport();
      if (!viewport.classList.contains("lc-shiki")) {
        throw new Error("read viewport not yet highlighted");
      }
      return viewport;
    });

    // No labeled args/result headers — only the rich view of the file body.
    expect(findSectionHeader("args")).toBeNull();
    expect(findSectionHeader("result")).toBeNull();

    // The "1: " / "2: " line-number prefixes that the read tool emits should
    // be stripped before highlighting.
    expect(resultViewport.textContent).toContain("import { useEffect }");
    expect(resultViewport.textContent).toContain("export const x = 1;");
    expect(resultViewport.textContent).not.toMatch(/^\s*1:\s/);
    expect(resultViewport.textContent).not.toMatch(/\n\s*2:\s/);

    // Shiki produces token <span style="color:..."> nodes — confirm the body
    // is rendered as colored spans, not as a single plain <pre>.
    expect(resultViewport.querySelectorAll('span[style*="color"]').length).toBeGreaterThan(0);
  });

  it("falls back to plain rendering when the read result has no detectable language", async () => {
    const item: RuntimeChatItem = {
      id: "toolu_read_unknown",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Read",
        kind: "read",
        status: "success",
        args: { file_path: "notes-without-extension" },
        result: "plain note body",
      },
      streams: {},
    };

    render(
      <AppProvider>
        <ToolCall item={item} />
      </AppProvider>,
    );

    fireEvent.click(getDisclosureTrigger());

    const resultViewport = await waitFor(() => {
      const viewport = findRichViewport();
      if (!viewport.textContent?.includes("plain note body")) {
        throw new Error("read viewport not populated yet");
      }
      return viewport;
    });

    // No labeled args/result headers — only the rich view of the file body.
    expect(findSectionHeader("args")).toBeNull();
    expect(findSectionHeader("result")).toBeNull();

    // A read result with an unknown language renders in a plain <pre>, not the
    // Shiki container.
    expect(resultViewport.tagName.toLowerCase()).toBe("pre");
    expect(resultViewport.classList.contains("lc-shiki")).toBe(false);
  });

  it("renders standalone Grok edit tool calls as rich diffs with counts", async () => {
    const item: RuntimeChatItem = {
      id: "toolu_grok_edit",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Edit: src/App.tsx",
        status: "success",
        args: {
          file_path: "src/App.tsx",
          old_string: "const title = 'old';",
          new_string: "const title = 'new';",
        },
        result: {
          type: "SearchReplace",
          tool_output_for_prompt: "The file src/App.tsx has been updated successfully.",
        },
      },
      streams: {},
    };

    render(
      <AppProvider>
        <ToolCall item={item} />
      </AppProvider>,
    );

    expect(document.body).toHaveTextContent("+1");
    expect(document.body).toHaveTextContent("-1");

    fireEvent.click(getDisclosureTrigger());

    await waitFor(() => {
      expect(document.body).toHaveTextContent(/const title = 'old'/);
      expect(document.body).toHaveTextContent(/const title = 'new'/);
    });
    expect(findSectionHeader("args")).toBeNull();
    expect(findSectionHeader("result")).toBeNull();
  });
});

describe("ToolCall — titled identifier-named tools", () => {
  it("titles a script row with what it called and keeps its code and result", async () => {
    const item: RuntimeChatItem = {
      id: "toolu_execute",
      type: "tool_call",
      state: "completed",
      streams: {},
      payload: {
        name: "Execute: poracode.git_commit, search",
        title: "Execute: poracode.git_commit, search",
        status: "success",
        args: { code: "return 1" },
        result: '{"ok":true}',
      },
    };

    render(
      <AppProvider>
        <ToolCall item={item} />
      </AppProvider>,
    );

    // The shared header renders a "Verb: detail" title as "Verb · detail".
    expect(getDisclosureTrigger().textContent).toContain("Execute · poracode.git_commit, search");

    fireEvent.click(getDisclosureTrigger());

    await waitFor(() => expect(findSectionHeader("args")).not.toBeNull());
    expect(findSectionHeader("result")).not.toBeNull();
  });

  it("labels a skill row from its skill argument", () => {
    const item: RuntimeChatItem = {
      id: "toolu_skill",
      type: "tool_call",
      state: "completed",
      streams: {},
      payload: {
        name: "Skill",
        status: "success",
        args: { skill: "gh-cli", id: "gh-cli" },
        result: "<skill_content>",
      },
    };

    render(
      <AppProvider>
        <ToolCall item={item} />
      </AppProvider>,
    );

    expect(getDisclosureTrigger().textContent).toContain("Skill · gh-cli");
  });

  it("renders the canonical compaction row, and keeps a failed one an ordinary row", () => {
    const compaction = (
      state: "started" | "updated" | "completed",
      payload: Record<string, unknown>,
    ): RuntimeChatItem => ({ id: "compact", type: "tool_call", state, streams: {}, payload });

    const running = render(
      <AppProvider>
        <ToolCall
          item={compaction("updated", {
            name: "ContextCompaction",
            status: "running",
            args: { trigger: "auto" },
          })}
        />
      </AppProvider>,
    );
    expect(document.body.textContent).toContain("Compacting context");
    expect(document.querySelector('[data-slot="disclosure-trigger"]')).toBeNull();
    running.unmount();

    const done = render(
      <AppProvider>
        <ToolCall
          item={compaction("completed", {
            name: "ContextCompaction",
            status: "success",
            args: { trigger: "auto" },
          })}
        />
      </AppProvider>,
    );
    expect(document.body.textContent).toContain("Context compacted");
    done.unmount();

    render(
      <AppProvider>
        <ToolCall
          item={compaction("completed", {
            name: "Compaction failed",
            status: "error",
            args: { trigger: "auto" },
            result: "boom",
          })}
        />
      </AppProvider>,
    );
    // A compaction that did not finish must never read as a completed one.
    expect(document.body.textContent).not.toContain("Context compacted");
    expect(getDisclosureTrigger().textContent).toContain("Compaction failed");
  });
});

describe("ToolCall — Canonical plan tools", () => {
  beforeAll(async () => {
    await DeferredItemMarkdownInner.preload();
  });

  it("renders plan_handoff with ListChecks icon and formatted Markdown instead of raw args JSON", async () => {
    const item: RuntimeChatItem = {
      id: "toolu_plan_handoff",
      type: "tool_call",
      state: "completed",
      streams: {},
      payload: {
        name: "plan_handoff",
        title: "Plan handoff",
        kind: "other",
        status: "success",
        args: {
          plan: "## Implementation Plan\n\n- Update **icon** styling\n- Verify `markdown` rendering",
        },
      },
    };

    const { container, unmount } = render(
      <AppProvider>
        <ToolCall item={item} />
      </AppProvider>,
    );

    const trigger = getDisclosureTrigger();
    expect(trigger.textContent).toContain("Plan handoff");
    expect(container.querySelector("svg.lucide-list-checks")).not.toBeNull();
    expect(container.querySelector("svg.lucide-wrench")).toBeNull();

    fireEvent.click(trigger);

    await waitFor(() => {
      const body = document.querySelector('[data-slot="disclosure-body"]');
      expect(body).not.toBeNull();
      expect(body?.querySelector("h2")?.textContent).toBe("Implementation Plan");
      expect(body?.querySelectorAll("ul li")).toHaveLength(2);
      expect(body?.querySelector('[data-streamdown="strong"]')?.textContent).toBe("icon");
      expect(body?.querySelector("code")?.textContent).toBe("markdown");
    });

    expect(findSectionHeader("args")).toBeNull();
    expect(document.body.textContent).not.toContain('"plan":');
    unmount();
  });

  it("renders plan_review markdown alongside result and secondary args keys", async () => {
    const item: RuntimeChatItem = {
      id: "toolu_plan_review",
      type: "tool_call",
      state: "completed",
      streams: {},
      payload: {
        name: "plan_review",
        title: "Plan review",
        kind: "other",
        status: "success",
        args: {
          reason: "Status report:\n- Steps 1-4 are **complete** (`ok`).",
          checkpoint: 2,
        },
        result: "Plan mode is on.",
      },
    };

    const { container } = render(
      <AppProvider>
        <ToolCall item={item} />
      </AppProvider>,
    );

    const trigger = getDisclosureTrigger();
    expect(trigger.textContent).toContain("Plan review");
    expect(container.querySelector("svg.lucide-list-checks")).not.toBeNull();
    expect(container.querySelector("svg.lucide-wrench")).toBeNull();

    fireEvent.click(trigger);

    await waitFor(() => {
      const body = document.querySelector('[data-slot="disclosure-body"]');
      expect(body).not.toBeNull();
      expect(body?.querySelector("ul li")).not.toBeNull();
      expect(body?.querySelector('[data-streamdown="strong"]')?.textContent).toBe("complete");
      expect(body?.querySelector("code")?.textContent).toBe("ok");
      expect(findSectionHeader("args")).not.toBeNull();
      expect(findSectionHeader("result")).not.toBeNull();
    });

    const bodyText = document.querySelector('[data-slot="disclosure-body"]')?.textContent ?? "";
    expect(bodyText).toContain('"checkpoint": 2');
    expect(bodyText).not.toContain('"reason":');
    expect(bodyText).toContain("Plan mode is on.");
  });

  it("preserves PlanProposal rendering for ExitPlanMode and exit_plan_mode", () => {
    for (const name of ["ExitPlanMode", "exit_plan_mode"] as const) {
      const { unmount } = render(
        <AppProvider>
          <ToolCall
            item={{
              id: `toolu_${name}`,
              type: "tool_call",
              state: "completed",
              streams: {},
              payload: {
                name,
                kind: "other",
                status: "success",
                args: { plan: "# Proposed changes\n- Keep PlanProposal intact" },
              },
            }}
          />
        </AppProvider>,
      );

      expect(document.body.textContent).toContain("Proposed plan");
      expect(document.body.textContent).toContain("Keep PlanProposal intact");
      unmount();
    }
  });

  it("keeps mcp_tool_call rows with plan names on Plug and raw args JSON", async () => {
    const item: RuntimeChatItem = {
      id: "toolu_mcp_plan",
      type: "mcp_tool_call",
      state: "completed",
      streams: {},
      payload: {
        name: "plan_review",
        kind: "other",
        status: "success",
        args: { reason: "Should remain JSON args" },
      },
    };

    const { container } = render(
      <AppProvider>
        <ToolCall item={item} />
      </AppProvider>,
    );

    expect(container.querySelector("svg.lucide-plug")).not.toBeNull();
    expect(container.querySelector("svg.lucide-list-checks")).toBeNull();

    fireEvent.click(getDisclosureTrigger());

    await waitFor(() => expect(findSectionHeader("args")).not.toBeNull());
    expect(document.querySelector('[data-slot="disclosure-body"]')?.textContent).toContain(
      '"reason": "Should remain JSON args"',
    );
  });
});

function getDisclosureTrigger(): HTMLElement {
  const trigger = document.querySelector('[data-slot="disclosure-trigger"]');
  if (!(trigger instanceof HTMLElement)) {
    throw new Error("disclosure trigger not found");
  }
  return trigger;
}

function findSectionHeader(label: string): HTMLElement | null {
  return (
    Array.from(document.querySelectorAll("div")).find((el) => el.textContent?.trim() === label) ??
    null
  );
}

function findRichViewport(): HTMLElement {
  const body = document.querySelector('[data-slot="disclosure-body"]');
  if (!(body instanceof HTMLElement)) throw new Error("disclosure body not found");
  const viewport = body.querySelector(".lc-shiki, pre");
  if (!(viewport instanceof HTMLElement)) throw new Error("rich viewport not found");
  return viewport;
}
