import type { ChatWidth } from "@/shared/settings";
import { chatColumnWidthPx } from "@/renderer/theme/applyAppearancePrefs";
import { CHAT_FONT_SIZE_VAR } from "../chatFontVars";

export {
  clearTimelineMeasurementCache,
  forgetTimelineMeasurements,
  MAX_TIMELINE_SNAPSHOT_ROWS,
  readTimelineMeasurements,
  type TimelineMeasurement,
  writeTimelineMeasurements,
} from "@/renderer/state/timelineMeasurementCache";

export function getTimelineMeasurementSignature(
  scrollElement: HTMLDivElement | null,
  chatWidth: ChatWidth = "standard",
): string | null {
  if (!scrollElement || scrollElement.clientWidth <= 0) return null;
  const columnCapPx = chatColumnWidthPx(chatWidth);
  const width =
    columnCapPx === null
      ? scrollElement.clientWidth
      : Math.min(scrollElement.clientWidth, columnCapPx);
  const fontSize = getComputedStyle(scrollElement).getPropertyValue(CHAT_FONT_SIZE_VAR).trim();
  return `${width}:${fontSize}`;
}
