import { useState } from "react";
import { Checkbox, SearchField } from "@heroui/react";
import { Folder } from "lucide-react";
import { Button } from "../../../../src/renderer/components/common/Button";
import { Input } from "../../../../src/renderer/components/common/Input";
import { TextArea } from "../../../../src/renderer/components/common/TextArea";
import { ToggleSwitch } from "../../../../src/renderer/components/common/ToggleSwitch";
import { Select } from "../../../../src/renderer/components/common/Select";

export function Inputs({ compact, disabled }) {
  const [picked, select] = useState("a");
  const [value, setValue] = useState("");
  const [enabled, toggle] = useState(false);
  return (
    <section className="text-sm" style={{ width: compact ? 344 : 416, display: "grid", gap: 16 }}>
      <Input aria-label="Name" className="w-full" placeholder="Name" isDisabled={disabled} />
      <SearchField
        aria-label="Search repositories"
        value={value}
        onChange={setValue}
        isDisabled={disabled}
        className="w-full"
      >
        <SearchField.Group>
          <SearchField.SearchIcon />
          <SearchField.Input placeholder="Search repositories…" />
          <SearchField.ClearButton aria-label="Clear search" />
        </SearchField.Group>
      </SearchField>
      <TextArea
        rows={3}
        className="w-full"
        autoSize={false}
        aria-label="Description"
        placeholder="Description"
        isDisabled={disabled}
      />
      <Select
        value={picked}
        onChange={select}
        options={[
          { id: "a", label: "Collapsed" },
          { id: "b", label: "Expanded" },
        ]}
        isDisabled={disabled}
      />
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span>Enable alerts</span>
        <ToggleSwitch
          aria-label="Enable alerts"
          isDisabled={disabled}
          isSelected={enabled}
          onChange={toggle}
        />
      </div>
      <Checkbox aria-label="Include changes" isDisabled={disabled}>
        <Checkbox.Content className="w-full min-w-0 items-center gap-3">
          <Checkbox.Control className="shrink-0 border border-[var(--hairline-strong)] bg-surface-secondary shadow-none">
            <Checkbox.Indicator />
          </Checkbox.Control>
          <span>Include changes</span>
        </Checkbox.Content>
      </Checkbox>
      <Button
        fullWidth
        variant="tertiary"
        className="form-field"
        isDisabled={disabled}
        onPress={() => {
          window.kitInvoked = "Choose folder";
        }}
      >
        <Folder />
        Choose folder
      </Button>
    </section>
  );
}
