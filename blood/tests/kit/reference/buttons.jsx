import { ButtonGroup } from "@heroui/react";
import { Check, ChevronDown, Plus, Search } from "lucide-react";
import { Button } from "../../../../src/renderer/components/common/Button";
import { IconButton } from "../../../../src/renderer/components/common/IconButton";

function record(name) {
  return () => {
    window.kitInvoked = name;
  };
}
export function Buttons({ compact, disabled }) {
  const panel = { display: "grid", gap: 16, width: compact ? 344 : 528 };
  const pair = { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 };
  const group = { display: "flex", alignItems: "center", justifyContent: "center", gap: 16 };
  return (
    <section style={panel}>
      <div style={pair}>
        <Button fullWidth variant="primary" isDisabled={disabled} onPress={record("Primary")}>
          Primary
        </Button>
        <Button fullWidth variant="secondary" isDisabled={disabled} onPress={record("Secondary")}>
          Secondary
        </Button>
        <Button fullWidth variant="ghost" isDisabled={disabled} onPress={record("Ghost")}>
          Ghost
        </Button>
        <Button fullWidth variant="danger" isDisabled={disabled} onPress={record("Delete")}>
          Delete
        </Button>
        <Button fullWidth variant="tertiary" isDisabled={disabled} onPress={record("Add folder")}>
          <Plus />
          Add folder
        </Button>
        <Button fullWidth variant="primary" isDisabled>
          Disabled
        </Button>
      </div>
      <div style={group}>
        <Button size="sm" isDisabled={disabled} onPress={record("Small")}>
          Small
        </Button>
        <Button size="md" isDisabled={disabled} onPress={record("Medium")}>
          Medium
        </Button>
        <Button size="lg" isDisabled={disabled} onPress={record("Large")}>
          Large
        </Button>
      </div>
      <div style={group}>
        <Button
          size="sm"
          variant="tertiary"
          className="gap-1"
          isDisabled={disabled}
          onPress={record("Save")}
        >
          <Check />
          Save
        </Button>
        <Button
          size="sm"
          variant="ghost"
          isIconOnly
          aria-label="Search"
          isDisabled={disabled}
          onPress={record("Search")}
        >
          <Search />
        </Button>
        <IconButton
          aria-label="New item"
          iconSize="md"
          tone="muted"
          compact={compact}
          isDisabled={disabled}
          onPress={record("New item")}
        >
          <Plus size={16} />
        </IconButton>
      </div>
      <div style={group}>
        <ButtonGroup size="sm" variant="tertiary" isDisabled={disabled}>
          <Button onPress={record("Commit")}>Commit</Button>
          <Button aria-label="Commit options" isIconOnly onPress={record("Commit options")}>
            <ChevronDown />
          </Button>
        </ButtonGroup>
      </div>
    </section>
  );
}
