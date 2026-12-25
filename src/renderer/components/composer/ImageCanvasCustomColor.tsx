import { useState } from "react";
import { ColorPicker, parseColor, type Color } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { ColorPickerControls } from "@/renderer/components/common/ColorPickerControls";

/**
 * Last swatch of the canvas palette: any color, chosen in a picker. It keeps
 * the chosen color, so pressing it again after a preset brings that color back.
 */
export function ImageCanvasCustomColor(props: {
  /** Ink in use, also the picker's starting point. */
  color: string;
  isActive: boolean;
  onColorChange: (color: string) => void;
}) {
  const { t } = useLingui();
  // The Color object, not its hex: a gray would otherwise lose its hue while dragging.
  const [custom, setCustom] = useState<Color | null>(null);
  const hex = custom?.toString("hex").toLowerCase();
  return (
    <ColorPicker
      value={custom ?? parseColor(props.color)}
      onChange={(next) => {
        setCustom(next);
        props.onColorChange(next.toString("hex").toLowerCase());
      }}
    >
      <ColorPicker.Trigger
        aria-label={t`Custom color`}
        aria-pressed={props.isActive}
        className={`poracode-image-canvas__color${hex ? "" : " poracode-image-canvas__color--any"}`}
        {...(hex ? { style: { color: hex }, onPress: () => props.onColorChange(hex) } : {})}
      />
      <ColorPicker.Popover className="gap-2" placement="top">
        <ColorPickerControls />
      </ColorPicker.Popover>
    </ColorPicker>
  );
}
