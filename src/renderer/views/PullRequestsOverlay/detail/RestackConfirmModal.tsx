import { Trans } from "@lingui/react/macro";
import { Modal } from "@/renderer/components/common/Modal";

export function RestackConfirmModal(props: {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  layerCount: number;
  onConfirm: () => void;
}) {
  const { isOpen, onOpenChange, layerCount, onConfirm } = props;
  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      size="sm"
      title={<Trans>Restack {layerCount} pull requests?</Trans>}
      footer={
        <>
          <Modal.CancelButton />
          <Modal.ActionButton
            onPress={() => {
              onOpenChange(false);
              onConfirm();
            }}
          >
            <Trans>Restack</Trans>
          </Modal.ActionButton>
        </>
      }
    >
      <p className="text-sm text-muted">
        <Trans>
          This rebases each open layer onto its updated parent in an isolated workspace and pushes
          with lease.
        </Trans>
      </p>
    </Modal>
  );
}
