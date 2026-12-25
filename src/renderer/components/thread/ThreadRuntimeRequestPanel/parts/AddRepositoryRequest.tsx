import { useLingui } from "@lingui/react/macro";
import type { UserInputOption } from "@/shared/contracts";
import { DEFAULT_APPROVAL_OPTION_IDS } from "@/shared/runtimeRequestForms";
import { Button } from "@/renderer/components/common/Button";
import { ThreadDockSection } from "../../ThreadDockUI";

interface AddRepositoryRequestDetails {
  readonly kind: "add_repository";
  readonly name: string;
  readonly reason?: string;
}

export function asAddRepositoryRequest(value: unknown): AddRepositoryRequestDetails | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { kind, name, reason } = value as Record<string, unknown>;
  if (kind !== "add_repository" || typeof name !== "string" || !name) return undefined;
  return { kind, name, ...(typeof reason === "string" && reason ? { reason } : {}) };
}

/** The agent asks for one more repository in this thread. */
export function AddRepositoryRequest(props: {
  request: AddRepositoryRequestDetails;
  allowId?: UserInputOption["optionId"];
  denyId?: UserInputOption["optionId"];
  isPending: boolean;
  onDecide: (optionId: string) => void;
}) {
  const { t } = useLingui();
  const { name, reason } = props.request;
  const title = t`Add ${name} to this thread?`;
  return (
    <ThreadDockSection className="border-b-0!" ariaLabel={title}>
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 px-3 py-2.5">
        <div className="min-w-0 flex-1 basis-60 text-xs">
          <p className="font-semibold text-foreground [overflow-wrap:anywhere]">{title}</p>
          {reason ? (
            <p className="max-h-32 overflow-y-auto text-muted [overflow-wrap:anywhere]">{reason}</p>
          ) : null}
        </div>
        <div className="flex min-w-0 max-w-full items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            isDisabled={props.isPending}
            onPress={() => props.onDecide(props.denyId ?? DEFAULT_APPROVAL_OPTION_IDS.deny)}
          >
            {t`Not now`}
          </Button>
          <Button
            size="sm"
            variant="tertiary"
            className="min-w-0"
            isPending={props.isPending}
            isDisabled={props.isPending}
            onPress={() => props.onDecide(props.allowId ?? DEFAULT_APPROVAL_OPTION_IDS.allow)}
          >
            <span className="min-w-0 truncate">{t`Add ${name}`}</span>
          </Button>
        </div>
      </div>
    </ThreadDockSection>
  );
}
