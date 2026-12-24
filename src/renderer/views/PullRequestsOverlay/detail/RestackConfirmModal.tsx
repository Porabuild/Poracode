import { Button, Modal } from "@heroui/react";
import { Trans } from "@lingui/react/macro";

export function RestackConfirmModal(props: {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  layerCount: number;
  onConfirm: () => void;
}) {
  const { isOpen, onOpenChange, layerCount, onConfirm } = props;
  return (
    <Modal.Backdrop isOpen={isOpen} onOpenChange={onOpenChange}>
      <Modal.Container>
        <Modal.Dialog className="sm:max-w-[420px]">
          <Modal.CloseTrigger />
          <Modal.Header>
            <Modal.Heading>
              <Trans>Restack {layerCount} pull requests?</Trans>
            </Modal.Heading>
          </Modal.Header>
          <Modal.Body>
            <p className="text-xs text-muted">
              <Trans>
                This rebases each open layer onto its updated parent in an isolated workspace and
                pushes with lease.
              </Trans>
            </p>
          </Modal.Body>
          <Modal.Footer>
            <Button slot="close" variant="ghost" className="text-muted">
              <Trans>Cancel</Trans>
            </Button>
            <Button
              variant="tertiary"
              onPress={() => {
                onOpenChange(false);
                onConfirm();
              }}
            >
              <Trans>Restack</Trans>
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
