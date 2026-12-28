// The same production wrappers and DOM slots are measured for each theme.
// Leaving out a data-slot silently loses compact minimum touch sizes.
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Button } from "../../src/renderer/components/common/Button";
import { Plus } from "lucide-react";
import { IconButton } from "../../src/renderer/components/common/IconButton";
import { Input } from "../../src/renderer/components/common/Input";
import { ToggleSwitch } from "../../src/renderer/components/common/ToggleSwitch";
export { applyAppearancePreferences } from "../../src/renderer/theme/applyAppearancePrefs";

export function mountControls(element) {
  const view = createRoot(element);
  flushSync(() =>
    view.render(
      <>
        {["sm", "md", "lg"].map((size) => (
          <div key={size} data-density={size}>
            <Button size={size} variant="primary">
              Action
            </Button>
            <Button size={size} variant="ghost" aria-label="Add" isIconOnly>
              +
            </Button>
            <Button size={size} variant="tertiary">
              <Plus />
              Add
            </Button>
            <Input size={size} aria-label="Name" placeholder="Name" />
          </div>
        ))}
        <Button size="sm" variant="tertiary" className="gap-1" data-compact-gap="">
          <Plus />
          Add
        </Button>
        <IconButton aria-label="New item" iconSize="md" tone="muted">
          <Plus size={16} />
        </IconButton>
        <Button variant="primary" isDisabled>
          Disabled
        </Button>
        <Button variant="danger">Remove</Button>
        <Button variant="tertiary" className="form-field">
          Folder
        </Button>
        <div className="m-thread-compose-dock">
          <div className="poracode-composer-shell">
            <Button className="poracode-composer-send" aria-label="Send" size="sm" isIconOnly>
              <Plus />
            </Button>
          </div>
        </div>
        <ToggleSwitch aria-label="Toggle" />
      </>,
    ),
  );
  function get(selector) {
    const node = element.querySelector(selector);
    if (!node) throw Error("Missing renderer probe " + selector);
    return node;
  }
  return {
    buttons: ["sm", "md", "lg"].map((size) =>
      get('[data-density="' + size + '"] > .button--primary'),
    ),
    icons: ["sm", "md", "lg"].map((size) =>
      get('[data-density="' + size + '"] > .button--icon-only'),
    ),
    tight: get("[data-compact-gap]"),
    toolbar: get('[aria-label="New item"]'),
    leading: ["sm", "md", "lg"].map((size) =>
      get('[data-density="' + size + '"] > .button--tertiary svg'),
    ),
    inputs: ["sm", "md", "lg"].map((size) => get('[data-density="' + size + '"] > .input')),
    composer: get(".poracode-composer-send"),
    disabled: get(".button--primary[data-disabled]"),
    track: get(".switch__control"),
    thumb: get(".switch__thumb"),
    switchNode: get(".switch"),
    ghost: get(".button--ghost"),
    picker: get(".form-field"),
    danger: get(".button--danger"),
    unmount: () => view.unmount(),
  };
}
