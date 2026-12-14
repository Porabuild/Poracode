import { PointerActivationConstraints } from "@dnd-kit/dom";
import { KeyboardSensor, PointerSensor } from "@dnd-kit/react";

/**
 * Sensors for collapsible card headers whose icon + title button both toggles
 * collapse on click/Enter/Space and drags to reorder on pointer movement or
 * Alt+Enter (and Alt+Space where the OS does not remap Option+Space).
 */
export const CARD_SORT_SENSORS = [
  PointerSensor.configure({
    activationConstraints: (event) =>
      event.pointerType === "touch"
        ? [new PointerActivationConstraints.Delay({ value: 250, tolerance: 5 })]
        : [new PointerActivationConstraints.Distance({ value: 5 })],
  }),
  KeyboardSensor.configure({
    preventActivation: (event, source) => {
      const target = source.handle ?? source.element;
      if (event.target !== target) return true;
      return target?.tagName === "BUTTON" && !event.altKey;
    },
  }),
];
