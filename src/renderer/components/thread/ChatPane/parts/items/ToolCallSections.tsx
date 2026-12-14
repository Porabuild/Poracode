import type { ReactNode } from "react";
import type { ToolCallPayload } from "@/shared/contracts";
import { extractPlanToolBody } from "@/shared/planToolPresentation";
import { CommandOutputViewport } from "./CommandOutputViewport";
import { ItemMarkdown } from "./ItemMarkdown";
import { extractAcpArgsPart, extractAcpResultPart, type ExtractedPart } from "./acpToolPayload";
import { isSkillTool } from "./toolDisplay";

export interface ToolCallSection {
  /** Optional stable React key when a section omits `label`. */
  key?: string;
  /** Label displayed above the viewport (e.g. `args`, `result`). */
  label?: string;
  part: ExtractedPart;
  /** When true, render through `ItemMarkdown` instead of the code/plain viewport. */
  renderAsMarkdown?: boolean;
}

/**
 * Build the expanded detail sections for a tool call. Canonical plan tools
 * surface their markdown document (`args.plan` / `args.reason`) first via
 * `ItemMarkdown`, followed by any secondary `args` keys and `result`.
 */
export function buildToolCallSections(
  payload: ToolCallPayload,
  itemType?: string,
): ToolCallSection[] {
  const planBody = itemType === "mcp_tool_call" ? undefined : extractPlanToolBody(payload);
  if (planBody) {
    return [
      {
        key: "plan-markdown",
        part: { text: planBody.markdown, language: "plain" },
        renderAsMarkdown: true,
      },
      ...(planBody.extraArgs ? [{ label: "args", part: planBody.extraArgs }] : []),
      { label: "result", part: extractAcpResultPart(payload) },
    ];
  }
  return [
    { label: "args", part: extractAcpArgsPart(payload) },
    {
      label: "result",
      part: extractAcpResultPart(payload),
      ...(isSkillTool(payload) ? { renderAsMarkdown: true } : {}),
    },
  ];
}

interface ToolCallSectionsProps {
  sections: ToolCallSection[];
  /** Optional content rendered above the structured sections (e.g. a stream-only body). */
  leading?: ReactNode;
}

/**
 * Render a list of labeled tool-call sections (args / result / etc.).
 * Each section gets a tiny header and a viewport whose language is picked
 * from the part's `isJson` flag, so JSON args get syntax highlighting while
 * plain output stays in a regular `<pre>`. Empty parts are skipped.
 */
export function ToolCallSections({ sections, leading }: ToolCallSectionsProps) {
  const visible = sections.filter((s) => s.part.text.length > 0);
  if (visible.length === 0 && !leading) return null;
  return (
    <div className="flex flex-col gap-2">
      {leading}
      {visible.map((section, idx) => (
        <div
          key={section.key ?? section.label ?? idx}
          className={idx > 0 ? "border-t border-[color:var(--separator)] pt-2" : undefined}
        >
          {section.label ? (
            <div className="mb-1 font-mono text-[10px] uppercase tracking-wide text-[color:var(--muted)]/80">
              {section.label}
            </div>
          ) : null}
          {section.renderAsMarkdown ? (
            <div
              className={
                section.label
                  ? "max-h-[min(24rem,50vh)] overflow-y-auto pr-1 [scrollbar-gutter:stable]"
                  : "max-h-[min(24rem,50vh)] overflow-y-auto border-l border-dashed border-[color:var(--border)] pl-3 pr-1 [scrollbar-gutter:stable]"
              }
            >
              <ItemMarkdown text={section.part.text} />
            </div>
          ) : (
            <CommandOutputViewport text={section.part.text} language={section.part.language} />
          )}
        </div>
      ))}
    </div>
  );
}
