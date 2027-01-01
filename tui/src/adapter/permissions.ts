import { z } from "zod";
import type { PermissionListOutput } from "@opencode/client";
import type { RequestPayload } from "@/shared/contracts";
import { permissionId } from "./ids";
import { ELICITATION_PERMISSION_OPTIONS, emptyFormElicitationPayload } from "./forms";
import { isNegativeOption } from "@/shared/runtimeRequestForms";

export type PermissionOption = { optionId: string; name: string };

export const DEFAULT_PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: "allow", name: "Allow" },
  { optionId: "deny", name: "Deny" },
];

export function selectPermissionOption(
  options: readonly PermissionOption[],
  decision: "once" | "always" | "reject",
) {
  const isNegative = (option: PermissionOption) =>
    isNegativeOption({ optionId: option.optionId, label: option.name });
  const label = (option: PermissionOption) => `${option.optionId} ${option.name}`;
  const positive = options.filter((option) => !isNegative(option));
  const once =
    positive.find((option) => !/(always|session|forever)/i.test(label(option))) ?? positive[0];
  if (decision === "reject") return options.find(isNegative)?.optionId;
  if (decision === "once") return once?.optionId;
  return (
    positive.find((option) => /(always|session)/i.test(label(option)))?.optionId ?? once?.optionId
  );
}

/** The live event and the history read must present the same decision. */
export function permissionInfoForRequest(
  sessionID: string,
  request: { requestId: string; requestType: string; payload: RequestPayload },
): PermissionListOutput[number] {
  const { payload, requestId, requestType } = request;
  const elicitation =
    requestType === "tool_user_input" ? emptyFormElicitationPayload(payload) : undefined;
  const summary = elicitation?.message || payload.summary;
  return {
    id: permissionId(requestId),
    sessionID,
    action: elicitation ? "elicitation" : requestType,
    resources: [],
    message: summary,
    metadata: {
      requestType,
      summary,
      details: z.json().safeParse(payload.details).data ?? null,
      options: elicitation
        ? [...ELICITATION_PERMISSION_OPTIONS]
        : payload.options?.length
          ? payload.options
          : DEFAULT_PERMISSION_OPTIONS.map(({ optionId, name }) => ({ optionId, label: name })),
    },
  };
}
