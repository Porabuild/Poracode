import { useEffect, useRef, useState } from "react";
import { AlertDialog, toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { AgentStatus, Thread, ThreadConfig } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import type { CrewMemberSelection, ThreadCrewBinding } from "@/shared/crew";
import type { ProviderHandoffContext } from "@/renderer/actions/providerHandoff";
import { switchThreadProviderInPlace } from "@/renderer/actions/providerSwitchActions";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { Button } from "@/renderer/components/common/Button";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import type { ProviderModelMenuProvider } from "@/renderer/components/common/ProviderModelMenu/parts/buildItems";
import { readThreadToolEnabled } from "@/renderer/components/composer/useThreadMentionItems";
import { resolveHandoffExtractSelection } from "@/renderer/components/thread/handoffExtraction";
import { useHostAgentStatuses } from "@/renderer/hooks/useHostAgentStatuses";
import { useAppStore } from "@/renderer/state/appStore";
import { findExperimentByThreadId } from "@/renderer/state/experimentStore";
import { hostRunsOnThisMachine } from "@/renderer/state/hostLocality";
import { useHostSetting } from "@/renderer/state/pairedHostSettings";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useProject } from "@/renderer/state/useThread";
import { crewModelLabelOf } from "./crewComposerModel";
import {
  buildLeadHandoffConfig,
  buildLeadHandoffProviders,
  resolveLeadHandoffContext,
} from "./leadHandoff";

/** What confirming resolved to, kept while the outgoing provider extracts context. */
interface LeadHandoffLaunch {
  agent: AgentStatus;
  targetConfig: ThreadConfig;
}

type PendingLeadHandoff = {
  /** The thread this handoff was requested for; a reused pane must not act on another's. */
  threadId: string;
  selection: CrewMemberSelection;
  binding: ThreadCrewBinding;
} & (
  | { phase: "confirm" }
  | { phase: "extracting"; launch: LeadHandoffLaunch }
  | { phase: "error"; launch: LeadHandoffLaunch; message: string }
);

/**
 * Hands a running thread's crew to a lead from another provider: the roster
 * asks `requestLeadHandoff`, a small confirm names the new lead, and confirming
 * switches the thread in place with its crew kept. When the history has to be
 * extracted by the outgoing provider first, the confirm itself shows that step,
 * so the handoff works in any pane. Render `confirmDialog` once wherever the
 * roster lives; build the roster's `leadProviders` with `buildLeadProviders` so
 * every provider that can lead a crew is offered.
 */
export function useLeadHandoffConfirm(thread: Thread) {
  const { t } = useLingui();
  const project = useProject(thread.projectId);
  const agents = useHostAgentStatuses(thread.remoteServerId, project?.location, {
    installedOnly: true,
  });
  const hiddenModelsByAgent = useHostSetting(
    isRemoteSession() ? undefined : thread.remoteServerId,
    "hiddenModels",
  );
  const providerConfigs = useSharedSettings((state) => state.providerConfigs);
  const providerModelPreferences = useSharedSettings((state) => state.providerModelPreferences);
  const readThreadToolsEnabled = useSharedSettings(readThreadToolEnabled);
  const threadMentionToolsAvailable = useAppStore(
    (state) => state.threadMentionToolsAvailableByThreadId[thread.id] === true,
  );
  const [pendingRequest, setPending] = useState<PendingLeadHandoff | null>(null);
  // Identifies the extraction run whose result may still be applied; cancelling
  // clears it so a late result or rejection of that run is ignored.
  const activeExtractionRef = useRef<object | null>(null);

  // A reused pane keeps this hook mounted while `thread` changes, and a closed
  // pane unmounts it. Either way the outgoing thread's handoff is over: drop
  // its confirm and abandon a running extraction so a late result can neither
  // switch a thread whose pane is gone nor show another thread's dialog.
  useEffect(() => {
    const threadId = thread.id;
    return () => {
      if (activeExtractionRef.current !== null) {
        activeExtractionRef.current = null;
        readBridge()
          .cancelExtractContext({ threadId })
          .catch(() => {});
      }
      setPending(null);
    };
  }, [thread.id]);
  // A request for another thread is stale: act on and show only this thread's own.
  const pending = pendingRequest?.threadId === thread.id ? pendingRequest : null;

  // An experiment candidate cannot switch provider in place
  // (`switchThreadProviderInPlace` ignores it), so it is offered no other lead.
  function buildLeadProviders(current: ProviderModelMenuProvider): ProviderModelMenuProvider[] {
    if (findExperimentByThreadId(thread.id)) return [current];
    return buildLeadHandoffProviders({ agents, hiddenModelsByAgent, current });
  }

  function requestLeadHandoff(selection: CrewMemberSelection, binding: ThreadCrewBinding) {
    if (findExperimentByThreadId(thread.id)) return;
    if (!agents.some((agent) => agent.kind === selection.agentKind)) return;
    setPending({ threadId: thread.id, selection, binding, phase: "confirm" });
  }

  const sourceAgent = agents.find((candidate) => candidate.kind === thread.agentKind);
  const sourcePresentationMode =
    thread.presentationMode ?? sourceAgent?.capabilities.presentationMode ?? "terminal";

  function switchLead(
    sourceThread: Thread,
    launch: LeadHandoffLaunch,
    handoffContext: ProviderHandoffContext,
  ) {
    // An empty prompt lets the switch send its default "continue" prompt.
    switchThreadProviderInPlace({
      thread: sourceThread,
      targetAgentKind: launch.agent.kind,
      targetConfig: launch.targetConfig,
      prompt: "",
      segments: undefined,
      handoffContext,
      targetLabel: launch.agent.label,
    }).catch((error: unknown) => toast.danger(friendlyError(error)));
  }

  /** Runs the outgoing provider's context extraction, then switches with its result. */
  async function extractAndSwitch(
    request: Pick<PendingLeadHandoff, "selection" | "binding">,
    launch: LeadHandoffLaunch,
  ) {
    const { selection, binding } = request;
    // The switch below happens after an await. It must act on the thread this
    // handoff was confirmed for, whichever thread the pane shows by then.
    const sourceThread = thread;
    const threadId = sourceThread.id;
    if (!sourceThread.sessionRef) {
      // Nothing stored and no session to extract from: the new lead starts
      // without context.
      setPending(null);
      switchLead(sourceThread, launch, { strategy: "context-file", extracted: null });
      return;
    }
    if (!project?.location) {
      setPending({ threadId, selection, binding, phase: "error", launch, message: "" });
      return;
    }
    const run = {};
    activeExtractionRef.current = run;
    setPending({ threadId, selection, binding, phase: "extracting", launch });
    try {
      const result = await readBridge().extractContext({
        threadId,
        agentKind: sourceThread.agentKind,
        sessionRef: sourceThread.sessionRef,
        projectLocation: project.location,
        ...(sourceThread.worktreePath ? { worktreePath: sourceThread.worktreePath } : {}),
        selection: resolveHandoffExtractSelection({
          thread: sourceThread,
          sourceAgent,
          sourcePresentationMode,
          hiddenModelsByAgent,
        }),
      });
      if (activeExtractionRef.current !== run) return;
      activeExtractionRef.current = null;
      setPending(null);
      switchLead(sourceThread, launch, { strategy: "context-file", extracted: result });
    } catch (error) {
      if (activeExtractionRef.current !== run) return;
      activeExtractionRef.current = null;
      setPending({
        threadId,
        selection,
        binding,
        phase: "error",
        launch,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function confirmHandoff() {
    const request = pending;
    if (request?.phase !== "confirm") return;
    const agent = agents.find((candidate) => candidate.kind === request.selection.agentKind);
    if (!agent) {
      setPending(null);
      return;
    }
    const targetConfig = buildLeadHandoffConfig({
      agent,
      selection: request.selection,
      binding: request.binding,
      sourceConfig: thread.config,
      deps: {
        lastDraftConfig: useAppStore.getState().projects.find((row) => row.id === thread.projectId)
          ?.lastDraftConfig,
        providerConfigs,
        providerModelPreferences,
        hiddenModelsByAgent,
      },
      projectLocation: project?.location,
    });
    const handoffContext = resolveLeadHandoffContext({
      thread,
      sourceLabel: sourceAgent?.label ?? thread.agentKind,
      sourcePresentationMode,
      targetAgent: agent,
      targetConfig,
      // A paired host reports its own resolved tool availability; this
      // machine's settings say nothing about whether that host can read its
      // history.
      readThreadToolEnabled: hostRunsOnThisMachine(thread)
        ? readThreadToolsEnabled
        : threadMentionToolsAvailable,
      threadMentionToolsAvailable,
    });
    const launch = { agent, targetConfig };
    if (!handoffContext) {
      // The history has to be extracted by the outgoing provider first.
      void extractAndSwitch(request, launch);
      return;
    }
    setPending(null);
    switchLead(thread, launch, handoffContext);
  }

  function cancelHandoff() {
    if (!pending) return;
    if (pending.phase === "extracting") {
      activeExtractionRef.current = null;
      readBridge()
        .cancelExtractContext({ threadId: thread.id })
        .catch(() => {});
    }
    setPending(null);
  }

  function startWithoutContext() {
    if (pending?.phase !== "error") return;
    const { launch } = pending;
    setPending(null);
    switchLead(thread, launch, { strategy: "context-file", extracted: null });
  }

  const targetAgent = pending
    ? agents.find((candidate) => candidate.kind === pending.selection.agentKind)
    : undefined;
  const targetModelLabel = pending ? crewModelLabelOf(agents, pending.selection) : "";
  // Names the provider with the model: a bare model label ("5.6 Luna") does not
  // say which provider the crew is being handed to.
  const targetLabel = targetAgent ? `${targetAgent.label} · ${targetModelLabel}` : targetModelLabel;
  const crewName = pending?.binding.name ?? t`Crew`;
  const confirmDialog = pending ? (
    <AlertDialog.Backdrop isOpen onOpenChange={(open) => !open && cancelHandoff()}>
      <AlertDialog.Container size="sm">
        <AlertDialog.Dialog>
          <AlertDialog.Header>
            <AlertDialog.Heading>{t`Hand off the lead?`}</AlertDialog.Heading>
          </AlertDialog.Header>
          {pending.phase === "confirm" ? (
            <AlertDialog.Body>
              {/* The new lead's provider and model are named only here, with its icon. */}
              <div className="flex items-start gap-2">
                {targetAgent ? (
                  <span aria-hidden="true" className="flex h-5 shrink-0 items-center">
                    <ProviderIcon
                      kind={targetAgent.kind}
                      {...(targetAgent.icon ? { icon: targetAgent.icon } : {})}
                      fallbackLabel={targetAgent.label}
                      tone="inactive"
                      className="size-4 shrink-0"
                    />
                  </span>
                ) : null}
                <p className="text-sm leading-5 text-muted">
                  {t`${crewName} stays, with ${targetLabel} as lead.`}
                </p>
              </div>
            </AlertDialog.Body>
          ) : null}
          {pending.phase === "extracting" ? (
            <AlertDialog.Body>
              <div className="flex items-center gap-3 py-2">
                <PixelLoader size="sm" />
                <p className="text-sm text-muted">
                  <Trans>Extracting context from {sourceAgent?.label ?? thread.agentKind}...</Trans>
                </p>
              </div>
            </AlertDialog.Body>
          ) : null}
          {pending.phase === "error" ? (
            <AlertDialog.Body>
              <div className="flex flex-col gap-2">
                <p className="text-sm">{t`Could not extract context.`}</p>
                {pending.message ? (
                  <p className="max-h-20 overflow-y-auto text-xs text-muted">{pending.message}</p>
                ) : null}
              </div>
            </AlertDialog.Body>
          ) : null}
          <AlertDialog.Footer>
            <Button slot="close" variant="ghost" className="text-muted">
              {t`Cancel`}
            </Button>
            {pending.phase === "confirm" ? (
              <Button variant="tertiary" onPress={confirmHandoff}>
                {t`Hand off`}
              </Button>
            ) : null}
            {pending.phase === "error" ? (
              <Button variant="secondary" onPress={startWithoutContext}>
                {t`Start Without Context`}
              </Button>
            ) : null}
          </AlertDialog.Footer>
        </AlertDialog.Dialog>
      </AlertDialog.Container>
    </AlertDialog.Backdrop>
  ) : null;

  return { requestLeadHandoff, confirmDialog, buildLeadProviders };
}
