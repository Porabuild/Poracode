import { Trans, useLingui } from "@lingui/react/macro";
import type { PrMergeMethod } from "@/shared/contracts";
import { ConfirmDialog } from "@/renderer/components/common";
import { MergeMethodLabel } from "./header/PrMergeConfirm";

/** Merging a stack lands several pull requests at once and cannot be undone. */
export function MergeStackConfirmDialog(props: {
  isOpen: boolean;
  onClose: () => void;
  layerCount: number;
  method: PrMergeMethod;
  onConfirm: () => void;
}) {
  const { t } = useLingui();
  const { layerCount, method } = props;
  return (
    <ConfirmDialog
      isOpen={props.isOpen}
      status="warning"
      confirmVariant="primary"
      title={t`Merge ${layerCount} pull requests?`}
      body={
        <>
          <MergeMethodLabel method={method} />
          {". "}
          <Trans>
            This pull request and every open layer below it are merged. This cannot be undone here.
          </Trans>
        </>
      }
      confirmLabel={t`Confirm merge`}
      onClose={props.onClose}
      onConfirm={() => {
        props.onClose();
        props.onConfirm();
      }}
    />
  );
}
