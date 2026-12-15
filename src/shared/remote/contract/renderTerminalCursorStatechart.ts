import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  TERMINAL_CURSOR_BOUNDS,
  TERMINAL_CURSOR_MACHINE_SPEC,
  type TerminalCursorRule,
} from "./terminalCursorMachineSpec";

function ruleTransitionLabel(rule: TerminalCursorRule): string {
  const kind = rule.kind ?? "any";
  const reason = rule.reason ? ` (${rule.reason})` : "";
  const clear = rule.clearBufferedOutput ? " [clear buffer]" : "";
  return `${kind} / ${rule.guard} -> ${rule.effect}${reason}${clear}`;
}

/**
 * Render a user-perspective Mermaid `stateDiagram-v2` directly from
 * `TERMINAL_CURSOR_MACHINE_SPEC` so engineers can review cursor-sync lifecycle
 * transitions alongside the generated Swift/Kotlin/TS reconcilers.
 */
export function renderTerminalCursorMermaid(): string {
  const byEffect = (effect: TerminalCursorRule["effect"]) =>
    TERMINAL_CURSOR_MACHINE_SPEC.rules.filter((rule) => rule.effect === effect);

  const lines: string[] = [
    "stateDiagram-v2",
    "  [*] --> Watching : terminalCursorWatching(watchId)",
    "",
    '  state "Watching (Pre-Baseline)" as Watching',
    '  state "Live Tail (Synchronized)" as LiveTail',
    '  state "Needs Resync (Awaiting Baseline)" as NeedsResync',
    "",
  ];

  // Watching transitions
  for (const rule of TERMINAL_CURSOR_MACHINE_SPEC.rules) {
    if (rule.guard === "staleWatch") {
      lines.push(`  Watching --> Watching : ${ruleTransitionLabel(rule)}`);
      lines.push(`  LiveTail --> LiveTail : ${ruleTransitionLabel(rule)}`);
      lines.push(`  NeedsResync --> NeedsResync : ${ruleTransitionLabel(rule)}`);
    } else if (rule.guard === "invalidRange") {
      lines.push(`  Watching --> NeedsResync : ${ruleTransitionLabel(rule)}`);
      lines.push(`  LiveTail --> NeedsResync : ${ruleTransitionLabel(rule)}`);
      lines.push(`  NeedsResync --> NeedsResync : ${ruleTransitionLabel(rule)}`);
    } else if (rule.guard === "preBaseline") {
      lines.push(`  Watching --> Watching : ${ruleTransitionLabel(rule)}`);
    } else if (
      rule.guard === "preBaselineWithoutGeneration" ||
      rule.guard === "preBaselineOverBudget"
    ) {
      lines.push(`  Watching --> NeedsResync : ${ruleTransitionLabel(rule)}`);
    } else if (rule.effect === "replace") {
      lines.push(`  Watching --> LiveTail : ${ruleTransitionLabel(rule)}`);
      lines.push(`  LiveTail --> LiveTail : ${ruleTransitionLabel(rule)}`);
      lines.push(`  NeedsResync --> LiveTail : ${ruleTransitionLabel(rule)}`);
    } else if (rule.effect === "resumeSuffix") {
      lines.push(`  LiveTail --> LiveTail : ${ruleTransitionLabel(rule)}`);
      lines.push(`  NeedsResync --> LiveTail : ${ruleTransitionLabel(rule)}`);
    } else if (rule.guard === "pendingResync") {
      lines.push(`  NeedsResync --> NeedsResync : ${ruleTransitionLabel(rule)}`);
    } else if (rule.effect === "resync") {
      lines.push(`  LiveTail --> NeedsResync : ${ruleTransitionLabel(rule)}`);
    } else if (rule.effect === "ignore" || rule.effect === "appendSuffix") {
      lines.push(`  LiveTail --> LiveTail : ${ruleTransitionLabel(rule)}`);
    }
  }

  lines.push("");
  lines.push(
    `  note right of Watching`,
    `    Pre-baseline buffer bounds:`,
    `    max ${TERMINAL_CURSOR_BOUNDS.maximumBufferedFrames} frames`,
    `    max ${TERMINAL_CURSOR_BOUNDS.maximumBufferedUtf16Units.toLocaleString("en-US")} UTF-16 units`,
    `  end note`,
    `  note right of LiveTail`,
    `    Display tail bound:`,
    `    max ${TERMINAL_CURSOR_BOUNDS.maximumTranscriptUtf16Units.toLocaleString("en-US")} UTF-16 units`,
    `    replace rules: ${byEffect("replace").length}, resumeSuffix rules: ${byEffect("resumeSuffix").length}`,
    `  end note`,
  );

  return `${lines.join("\n")}\n`;
}

/**
 * Render the complete checked-in documentation page for the terminal-cursor
 * reconciliation state machine. Drift is rejected by unit tests.
 */
export function renderTerminalCursorStatechartMarkdown(): string {
  const ruleLines = TERMINAL_CURSOR_MACHINE_SPEC.rules.map(
    (rule, index) =>
      `${index + 1}. **\`${rule.id}\`** — kind: \`${rule.kind ?? "any"}\`, guard: \`${rule.guard}\`, effect: \`${rule.effect}\`${rule.reason ? `, reason: \`${rule.reason}\`` : ""}${rule.clearBufferedOutput ? ", clears pre-baseline buffer" : ""}`,
  );

  return [
    "# Terminal Cursor Reconciliation Statechart",
    "",
    `> Generated directly from \`src/shared/remote/contract/terminalCursorMachineSpec.ts\` (spec v${TERMINAL_CURSOR_MACHINE_SPEC.specVersion}). Do not hand-edit; regenerate with \`node --disable-warning=ExperimentalWarning --import ./scripts/remote-v3-ts-register.mjs src/shared/remote/contract/renderTerminalCursorStatechart.ts --write\`.`,
    "",
    "## User-Perspective Statechart",
    "",
    "```mermaid",
    renderTerminalCursorMermaid().trimEnd(),
    "```",
    "",
    "## Ordered First-Match Rule Table",
    "",
    ...ruleLines,
    "",
    "## Protocol Bounds",
    "",
    `- Cursor units: \`${TERMINAL_CURSOR_BOUNDS.cursorUnits}\``,
    `- Max display tail: \`${TERMINAL_CURSOR_BOUNDS.maximumTranscriptUtf16Units}\` UTF-16 units (never splits surrogate pairs)`,
    `- Max pre-baseline buffered units: \`${TERMINAL_CURSOR_BOUNDS.maximumBufferedUtf16Units}\` UTF-16 units`,
    `- Max pre-baseline buffered frames: \`${TERMINAL_CURSOR_BOUNDS.maximumBufferedFrames}\` frames`,
    "",
  ].join("\n");
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun && process.argv.includes("--write")) {
  const outPath = resolve(process.cwd(), "docs/terminal-cursor-statechart.md");
  writeFileSync(outPath, renderTerminalCursorStatechartMarkdown(), "utf8");
}
