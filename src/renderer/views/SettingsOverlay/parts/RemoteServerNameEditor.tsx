import { useEffect, useRef, useState } from "react";
import { Button } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { Check, X } from "lucide-react";
import { CompactInput } from "./CompactInput";

/** Inline rename for one saved connection, shared by its list row and its page. */
export function RemoteServerNameEditor(props: {
  readonly name: string;
  readonly onSave: (name: string) => void;
  readonly onClose: () => void;
}) {
  const { t } = useLingui();
  const [draft, setDraft] = useState(props.name);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const save = () => {
    const name = draft.trim();
    if (!name) return;
    props.onSave(name);
    props.onClose();
  };

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      <CompactInput
        value={draft}
        ariaLabel={t`Name`}
        placeholder={props.name}
        inputRef={inputRef}
        onChange={setDraft}
        onEnter={save}
        onEscape={props.onClose}
      />
      <Button
        variant="ghost"
        size="sm"
        isIconOnly
        aria-label={t`Save`}
        isDisabled={!draft.trim()}
        onPress={save}
      >
        <Check className="size-3.5" />
      </Button>
      <Button variant="ghost" size="sm" isIconOnly aria-label={t`Cancel`} onPress={props.onClose}>
        <X className="size-3.5" />
      </Button>
    </div>
  );
}
