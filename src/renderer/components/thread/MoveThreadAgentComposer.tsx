import { useEffect, useRef, useState } from "react";
import { useLingui } from "@lingui/react/macro";
import type { AgentStatus, ThreadConfig } from "@/shared/contracts";
import { capabilitiesForPresentation } from "@/shared/agentSelection";
import { canLeadCrew, threadCrewBinding } from "@/shared/crew";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { applyCrewComposerControls } from "../crew/applyCrewComposerControls";
import { ThreadComposer } from "./ThreadComposer";
import { useProviderTargetSelection } from "./providerTargetSelection";

export interface MoveThreadAgentValue {
  readonly kind: string;
  readonly config: ThreadConfig;
}

/**
 * The move-to-machine target agent picker: the same provider/model/effort/
 * context/fast/access controls the continue-in-provider dialog offers, over a
 * plain chat message box. Chat presentation only — no attachments, slash
 * commands, mentions, MCP, or plan-mode panel. Unlike that dialog the candidate
 * list includes the thread's own agent, so the user can keep the provider or
 * switch to any other ready one on every move.
 *
 * A crew bound to the source thread comes along: it stays in the reported
 * config, and the provider trigger shows its name, until the user makes an
 * explicit provider/model pick (a plain pick drops it, as the crew's roles were
 * chosen for the old lead), the selected agent cannot lead a crew, or the
 * target host does not carry crews (`carriesCrew` false). An automatic
 * replacement lead the dialog opens on keeps the crew like any other lead that
 * can lead one.
 *
 * The component is uncontrolled: `value` seeds the opening selection (the
 * dialog remounts it per target via `key`), and `onChange` reports the live
 * `{ kind, config }` the move commit should carry.
 */
export function MoveThreadAgentComposer(props: {
  readonly agents: readonly AgentStatus[];
  readonly value: MoveThreadAgentValue;
  readonly onChange: (next: MoveThreadAgentValue) => void;
  /** The target host keeps a moved thread's crew; false hides and drops it. */
  readonly carriesCrew: boolean;
  readonly prompt: string;
  readonly onPromptChange: (value: string) => void;
  readonly placeholder: string;
  readonly isDisabled: boolean;
  /** The composer card fills the height its parent gives it (the compact dialog). */
  readonly fillHeight?: boolean;
}) {
  const { t } = useLingui();
  const hiddenModels = useSharedSettings((s) => s.hiddenModels);
  const providerConfigs = useSharedSettings((s) => s.providerConfigs);
  const providerModelPreferences = useSharedSettings((s) => s.providerModelPreferences);
  const lastPresentationModeByAgent = useSharedSettings((s) => s.lastPresentationModeByAgent);
  const setLastPresentationMode = useSharedSettings((s) => s.setLastPresentationMode);

  // The opening selection's crew, kept verbatim; the selection hook never sees it.
  const [openingConfig] = useState(() => {
    const { crew, ...rest } = props.value.config;
    return { crew, rest };
  });
  const [crewDropped, setCrewDropped] = useState(false);

  const selection = useProviderTargetSelection({
    agents: props.agents,
    initialAgentKind: props.value.kind,
    initialPresentationMode: "gui",
    resolveInitialConfig: () => openingConfig.rest,
    providerConfigs,
    providerModelPreferences,
    hiddenModelsByAgent: hiddenModels,
    lastPresentationModeByAgent,
    sourcePresentationMode: "gui",
    setLastPresentationMode,
    isDisabled: props.isDisabled,
  });

  const { agentKind, presentationMode, config } = selection;
  const agentCanLeadCrew = selection.agent
    ? canLeadCrew(capabilitiesForPresentation(selection.agent.capabilities, "gui"), "gui")
    : false;
  const carriedCrew =
    crewDropped || !agentCanLeadCrew || !props.carriesCrew ? undefined : openingConfig.crew;
  const crewBinding = carriedCrew ? threadCrewBinding({ crew: carriedCrew }) : undefined;

  const onChangeRef = useRef(props.onChange);
  useEffect(() => {
    onChangeRef.current = props.onChange;
  });
  useEffect(() => {
    // A saved provider config may carry a crew (an older app wrote them); only
    // the opening selection's crew, from the source thread, is ever reported.
    const { crew: _savedCrew, ...reported } = config;
    onChangeRef.current({
      kind: agentKind,
      config: carriedCrew === undefined ? reported : { ...reported, crew: carriedCrew },
    });
  }, [agentKind, config, carriedCrew]);

  // A plain provider/model pick leaves the crew behind. It is read-only here:
  // no roster, no crew picker rows, just the carried crew's name on the trigger.
  const pickDropsCrewControls = selection.controls.map((control) =>
    control.kind === "provider-model"
      ? {
          ...control,
          onChange: (next: Parameters<typeof control.onChange>[0]) => {
            setCrewDropped(true);
            control.onChange(next);
          },
        }
      : control,
  );
  const controls = crewBinding
    ? applyCrewComposerControls(pickDropsCrewControls, {
        crewSection: {
          entries: [],
          current: { name: crewBinding.name ?? t`Crew` },
          ...(crewBinding.crewId ? { currentCrewId: crewBinding.crewId } : {}),
          canCreate: false,
          onSelect: () => undefined,
        },
      })
    : pickDropsCrewControls;

  return (
    <ThreadComposer
      compact
      {...(props.fillHeight ? { fillHeight: true } : {})}
      variant="draft"
      hideSubmitButton
      controls={controls}
      toolbarLayoutKey={[
        agentKind,
        presentationMode,
        config.model,
        config.effort ?? "",
        config.contextSize ?? "",
        config.fast ? "fast" : "normal",
        config.thinking ? "thinking" : "standard",
        crewBinding ? (crewBinding.name ?? "crew") : "",
      ].join("|")}
      prompt={props.prompt}
      placeholder={props.placeholder}
      promptDisabled={props.isDisabled}
      submitLabel={t`Move`}
      submitDisabled
      onPromptChange={props.onPromptChange}
      onSubmit={() => undefined}
    />
  );
}
