import { useEffect } from "react";
import { Sparkles } from "lucide-react";
import { Trans } from "@lingui/react/macro";
import { readBridge } from "@/renderer/bridge";
import { Modal } from "@/renderer/components/common/Modal";
import { ChangelogView } from "@/renderer/components/changelog/ChangelogView";
import { openChangelogSettings } from "@/renderer/actions/panelActions";
import { useChangelogStore, useUnseenReleases } from "@/renderer/state/changelogStore";
import { productNameFor } from "@/shared/channel";

/**
 * The "What's New" dialog. It opens from the sidebar or another explicit user
 * action. When opened after an update it lists every release the user hasn't
 * read; when already caught up it shows the latest release. Opening or closing
 * the dialog marks the current version as read.
 */
export function WhatsNewOverlay() {
  const open = useChangelogStore((s) => s.whatsNewOpen);
  const bootstrapSeenState = useChangelogStore((s) => s.bootstrapSeenState);
  const loadChangelog = useChangelogStore((s) => s.loadChangelog);

  // Once per launch: initialize the seen marker (fresh profiles only) and fetch
  // the latest changelog from the marketing site.
  useEffect(() => {
    bootstrapSeenState();
    void loadChangelog();
  }, [bootstrapSeenState, loadChangelog]);

  return (
    <Modal
      isOpen={open}
      onOpenChange={(next) => {
        if (!next) useChangelogStore.getState().dismissWhatsNew();
      }}
      size="md"
    >
      {open ? <WhatsNewBody /> : null}
    </Modal>
  );
}

function WhatsNewBody() {
  const bridge = readBridge();
  const productName = productNameFor(bridge.channel);
  const allReleases = useChangelogStore((s) => s.releases);
  const unseen = useUnseenReleases();
  // After an update, show everything unread; when caught up (opened manually
  // from the sidebar), fall back to the most recent release so the dialog is
  // never empty.
  const isUpdate = unseen.length > 0;
  const latest = allReleases[0];
  const releases = isUpdate ? unseen : latest ? [latest] : [];

  function dismiss() {
    useChangelogStore.getState().dismissWhatsNew();
  }

  function viewFullChangelog() {
    dismiss();
    openChangelogSettings();
  }

  return (
    <>
      <Modal.Header
        icon={<Sparkles className="size-5" />}
        iconClassName="bg-accent/15 text-accent"
        title={<Trans>What's New</Trans>}
        description={
          isUpdate ? (
            <Trans>
              {productName} was updated to v{bridge.appVersion}.
            </Trans>
          ) : undefined
        }
      />
      <Modal.Body className="max-h-[60vh]">
        <ChangelogView releases={releases} />
      </Modal.Body>
      <Modal.Footer>
        <Modal.CancelButton onPress={viewFullChangelog}>
          <Trans>View full changelog</Trans>
        </Modal.CancelButton>
        <Modal.ActionButton onPress={dismiss}>
          <Trans>Got it</Trans>
        </Modal.ActionButton>
      </Modal.Footer>
    </>
  );
}
