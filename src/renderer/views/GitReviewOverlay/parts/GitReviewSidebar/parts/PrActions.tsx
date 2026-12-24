import { useLingui } from "@lingui/react/macro";
import { GitReviewSection } from "./GitReviewSection";
import { SplitActionButton } from "./SplitActionButton";
import { usePrPanelActions, type PrPanelActionsInput } from "./usePrPanelActions";

/** Footer button for the pull request's next step; empty while it waits in a merge queue. */
export function PrActions(props: PrPanelActionsInput) {
  const { t } = useLingui();
  const { primary, alternatives } = usePrPanelActions(props);
  if (!primary) return null;
  return (
    <GitReviewSection>
      <SplitActionButton
        primary={primary}
        alternatives={alternatives}
        menuLabel={t`PR actions`}
        menuTriggerLabel={t`More PR actions`}
        isMenuDisabled={props.prLoading}
      />
    </GitReviewSection>
  );
}
