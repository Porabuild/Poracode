import { useState } from "react";
import { Check } from "lucide-react";
import { Label } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Input } from "@/renderer/components/common";
import { Modal } from "@/renderer/components/common/Modal";
import type { ProfileIdentity } from "@/shared/contracts";
import { initialsFor } from "../format";

const AVATAR_PALETTE = [
  "oklch(0.62 0.11 245)",
  "oklch(0.6 0.14 295)",
  "oklch(0.58 0.15 25)",
  "oklch(0.6 0.13 150)",
  "oklch(0.66 0.13 78)",
  "oklch(0.6 0.12 200)",
];

export function EditProfileDialog(props: {
  open: boolean;
  identity: ProfileIdentity;
  onClose: () => void;
  onSave: (identity: ProfileIdentity) => Promise<void>;
}) {
  const { t } = useLingui();
  const { open, identity, onClose, onSave } = props;
  const [name, setName] = useState(identity.name);
  const [handle, setHandle] = useState(identity.handle);
  const [avatarColor, setAvatarColor] = useState(identity.avatarColor);
  const [saving, setSaving] = useState(false);

  // Reset the form to the latest identity each time the dialog opens (or the
  // identity changes while open). Applied during render instead of an effect
  // so opening never paints a frame with the previous identity's values. The
  // previous open/identity pair is tracked as one object so the two stay in
  // sync.
  const [prevFormSource, setPrevFormSource] = useState({ open, identity });
  if (prevFormSource.open !== open || prevFormSource.identity !== identity) {
    setPrevFormSource({ open, identity });
    if (open) {
      setName(identity.name);
      setHandle(identity.handle);
      setAvatarColor(
        AVATAR_PALETTE.includes(identity.avatarColor) ? identity.avatarColor : AVATAR_PALETTE[0]!,
      );
    }
  }

  async function handleSave() {
    setSaving(true);
    try {
      await onSave({
        ...identity,
        name: name.trim() || identity.name,
        handle,
        avatarColor,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      size="sm"
      title={<Trans>Edit profile</Trans>}
      icon={
        <div
          className="flex size-10 items-center justify-center rounded-full text-sm font-semibold text-white"
          style={{ backgroundColor: avatarColor }}
        >
          {initialsFor(name || identity.name)}
        </div>
      }
      iconClassName="bg-transparent"
      bodyClassName="gap-4"
      footer={
        <>
          <Modal.CancelButton onPress={onClose} />
          <Modal.ActionButton isPending={saving} onPress={() => void handleSave()}>
            <Trans>Save</Trans>
          </Modal.ActionButton>
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        <Label className="text-xs text-muted">
          <Trans>Name</Trans>
        </Label>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t`Your name`} />
      </div>

      <div className="flex flex-col gap-1.5">
        <Label className="text-xs text-muted">
          <Trans>Handle</Trans>
        </Label>
        <Input
          value={handle}
          onChange={(e) => setHandle(e.target.value.replace(/[^a-zA-Z0-9]/g, "").toLowerCase())}
          placeholder={t`handle`}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <Label className="text-xs text-muted">
          <Trans>Avatar color</Trans>
        </Label>
        <div className="flex gap-2">
          {AVATAR_PALETTE.map((color) => (
            <button
              key={color}
              type="button"
              aria-label={t`Avatar color ${color}`}
              onClick={() => setAvatarColor(color)}
              className="flex size-7 items-center justify-center rounded-full transition-transform hover:scale-105"
              style={{ backgroundColor: color }}
            >
              {avatarColor === color ? <Check className="size-3.5 text-white" /> : null}
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}
