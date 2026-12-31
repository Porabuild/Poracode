import { allUsageProviderDescriptors, pickUsageRings } from "@poracode/agents-usage/providers";
import { AnimatedTerminalIcon } from "../../../../src/renderer/components/common/AnimatedTerminalIcon";
import { AnimatingPlanIcon } from "../../../../src/renderer/components/common/AnimatingPlanIcon";
import {
  ContextUsageRing,
  ThreadContextIndicator,
} from "../../../../src/renderer/components/thread/ThreadContextIndicator";
import { ProviderUsageCircle } from "../../../../src/renderer/components/providers/ProviderUsageCircle";

const GAP = 12;

function summary(percent) {
  const known = percent !== undefined;
  const used = known ? (percent === 60 ? 120000 : 71000) : undefined;
  const max = known ? 200000 : undefined;
  const usedLabel = known ? String(used / 1000) + "K" : "Unknown";
  return {
    ...(known
      ? {
          usedTokens: used,
          maxTokens: max,
          remainingTokens: max - used,
          percent,
        }
      : {}),
    breakdown: [],
    usedLabel,
    maxLabel: known ? "200K" : "Unknown",
    remainingLabel: known ? String((max - used) / 1000) + "K" : "Unknown",
    percentLabel: known ? `${percent}%` : "Context",
    headline: known ? `${percent}% full` : "Context usage",
    detail: known ? usedLabel + " / 200K tokens" : "Provider has not reported token usage.",
  };
}

function Row({ cellWidth, height, children }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: GAP,
        width: "100%",
        height,
      }}
    >
      {children.map((child, index) => (
        <div
          key={index}
          style={{
            width: cellWidth,
            height,
            display: "grid",
            placeItems: "center",
            flex: "0 0 auto",
          }}
        >
          {child}
        </div>
      ))}
    </div>
  );
}

const windows = (values) => [
  { id: "session-5h", label: "Session", usedPercent: values[0] },
  ...(values.length > 1 ? [{ id: "weekly", label: "Weekly", usedPercent: values[1] }] : []),
];

export function Indicators({ compact, disabled }) {
  const descriptor = allUsageProviderDescriptors().find(({ id }) => {
    const { outer, inner } = pickUsageRings(id, windows([64, 88]));
    return outer?.usedPercent === 64 && inner?.usedPercent === 88;
  });
  if (!descriptor) throw Error("Expected an installed two-window descriptor");
  const width = compact ? 344 : 520;
  return (
    <fieldset
      disabled={disabled}
      inert={disabled}
      style={{ display: "grid", gap: GAP, width, border: 0, minWidth: 0, padding: 0, margin: 0 }}
    >
      <Row cellWidth={48} height={36}>
        <AnimatedTerminalIcon className="size-3.5" />
        <AnimatedTerminalIcon className="size-3.5" isBusy />
        <AnimatingPlanIcon className="size-3" />
        <AnimatingPlanIcon className="size-3 poracode-plan-proposal-icon" />
      </Row>
      <Row cellWidth={48} height={36}>
        <ThreadContextIndicator summary={summary(36)} isOpen={false} onToggle={() => {}} />
        <ThreadContextIndicator summary={summary(undefined)} isOpen={false} onToggle={() => {}} />
        <ThreadContextIndicator summary={summary(60)} isOpen onToggle={() => {}} />
      </Row>
      <Row cellWidth={40} height={32}>
        <ContextUsageRing percent={45} />
        <ContextUsageRing percent={75} />
        <ContextUsageRing percent={95} />
        <ContextUsageRing percent={undefined} />
        <ContextUsageRing percent={0} />
      </Row>
      <Row cellWidth={36} height={44}>
        <ProviderUsageCircle
          kind="alpha"
          windows={windows([42])}
          size={28}
          showProviderIcon={false}
        />
        <ProviderUsageCircle
          kind={descriptor.id}
          windows={windows([64, 88])}
          size={28}
          showProviderIcon={false}
        />
        <ProviderUsageCircle
          kind="alpha"
          windows={windows([75])}
          size={28}
          showProviderIcon={false}
        />
        <ProviderUsageCircle
          kind="alpha"
          windows={windows([100])}
          size={28}
          showProviderIcon={false}
        />
        <ProviderUsageCircle kind="alpha" windows={undefined} size={28} showProviderIcon={false} />
        <ProviderUsageCircle
          kind="alpha"
          windows={windows([35])}
          size={16}
          showProviderIcon={false}
        />
        <ProviderUsageCircle
          kind="alpha"
          windows={windows([0])}
          size={28}
          showProviderIcon={false}
        />
      </Row>
    </fieldset>
  );
}
