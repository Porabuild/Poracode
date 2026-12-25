import type { ReactNode } from "react";
import { Button, Label, TextField } from "@heroui/react";
import { Input } from "@/renderer/components/common/Input";
import { TextArea } from "@/renderer/components/common/TextArea";
import { House } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import type {
  AgentStatus,
  Project,
  ProjectLocation,
  ThreadPresentationMode,
} from "@/shared/contracts";
import { Select, ToggleSwitch } from "@/renderer/components/common";
import { useProjectIconNode } from "@/renderer/components/common/ProjectIcon";
import { ProjectLocationIcon } from "@/renderer/components/common/ProjectRemoteServer";
import { useAppStore } from "@/renderer/state/appStore";
import { HOME_PROJECT_ID, isHomeProject } from "@/shared/homeScope";
import { capabilitiesForPresentation, resolveReasoningSelection } from "@/shared/agentSelection";
import { resolveFastValue } from "@/renderer/components/thread/threadDraftViewHelpers";
import {
  buildModelPickerControls,
  buildProviderModelMenuProviders,
} from "@/renderer/components/thread/buildModelPickerControls";
import { ThreadComposer } from "@/renderer/components/thread/ThreadComposer";
import { ActionTabs } from "./ActionTabs";
import { EndDateRow } from "./EndDateRow";
import { PresetCards } from "./PresetCards";
import { PaneHeader } from "../detail/PaneHeader";
import type { AutomationPreset } from "../hooks/useAutomationPresets";
import { ScheduleFormRow as FieldRow, SCHEDULE_CONTROL_WIDTH } from "./ScheduleFormRow";
import { ScheduleExecutionSection } from "./ScheduleExecutionSection";
import {
  DEVICE_LOCAL_TIME_ZONE,
  deviceTimeZone,
  type IntervalUnit,
  isHeartbeatTargetThread,
  type RepeatMode,
  type ScheduleDraft,
  scheduleDraftIsValid,
  scheduleDraftAutomationIssue,
  scheduleDraftCommandIsValid,
  scheduleDraftEndsTooSoon,
  scheduleDraftPreview,
  scheduleDraftWithAction,
  isHeartbeatDraft,
  weekdayShortNames,
} from "../model/scheduleDraft";

// Schedule execution uses the GUI structured runtime, so the model picker
// mirrors the Chat presentation surface.
const PRESENTATION_MODE: ThreadPresentationMode = "gui";

interface AutomationEditorProps {
  remoteMachineId?: string;
  /** Starting points offered while the form is still empty. */
  presets: AutomationPreset[];
  agents: AgentStatus[];
  /** Whether this host can run shell commands and stop at an end date. */
  supportsOptions: boolean;
  busy: boolean;
  draft: ScheduleDraft;
  onChange: (draft: ScheduleDraft) => void;
  onClose: () => void;
  onSave: () => void;
}

function projectLocationLabel(location: ProjectLocation): string {
  return location.kind === "wsl" ? `${location.distro}: ${location.linuxPath}` : location.path;
}

function ScheduleProjectIcon(props: { project: Project }) {
  const customIcon = useProjectIconNode(props.project, "size-4 text-muted");
  return customIcon ?? <ProjectLocationIcon location={props.project.location} />;
}

/** A titled group of rows, matching the settings section header treatment. */
function EditorSection(props: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-1">
      <h3 className="text-sm font-semibold text-foreground">{props.title}</h3>
      <div>{props.children}</div>
    </section>
  );
}

export function AutomationEditor(props: AutomationEditorProps) {
  const { t, i18n } = useLingui();
  const compact = useCompactLayout();
  const controlWidth = compact ? "w-full" : SCHEDULE_CONTROL_WIDTH;
  const projects = useAppStore((state) => state.projects);
  const allThreads = useAppStore((state) => state.threads);
  const projectIds = new Map(
    projects.map((project) => [project.id, project.remoteId ?? project.id]),
  );
  const threads = allThreads
    .filter((thread) =>
      props.remoteMachineId
        ? thread.remoteServerId === props.remoteMachineId
        : !thread.remoteServerId,
    )
    .map((thread) =>
      props.remoteMachineId
        ? {
            ...thread,
            id: thread.remoteId ?? thread.id,
            projectId: projectIds.get(thread.projectId) ?? thread.projectId,
          }
        : thread,
    );
  const draft = props.draft;
  const shell = draft.action === "shell";
  const heartbeat = isHeartbeatDraft(draft);
  const heartbeatTargetIsValid =
    !heartbeat ||
    threads.some(
      (thread) =>
        thread.id === draft.heartbeatTargetThreadId && isHeartbeatTargetThread(thread, draft),
    );
  const projectOptions = [
    {
      id: HOME_PROJECT_ID,
      label: t`Home`,
      icon: <House className="size-4 shrink-0 text-muted" />,
    },
    ...projects
      .filter(
        (project) =>
          !isHomeProject(project) &&
          (props.remoteMachineId
            ? project.remoteServerId === props.remoteMachineId
            : !project.remoteServerId),
      )
      .map((project) => ({
        id: props.remoteMachineId ? (project.remoteId ?? project.id) : project.id,
        label: project.name,
        icon: <ScheduleProjectIcon project={project} />,
        detail: projectLocationLabel(project.location),
      })),
  ];
  // A schedule can reference a project that was deleted since it was created.
  // Surface it as a fallback option (rather than silently snapping to Home) so
  // the stale selection stays visible and is preserved unless the user changes
  // it.
  const missingProjectId =
    draft.projectId != null && !projectOptions.some((option) => option.id === draft.projectId)
      ? draft.projectId
      : null;
  const projectSelectOptions = missingProjectId
    ? [...projectOptions, { id: missingProjectId, label: t`Unavailable project` }]
    : projectOptions;
  const selectedAgent = props.agents.find((agent) => agent.kind === draft.agentKind);
  const automationIssue = scheduleDraftAutomationIssue(draft);
  const completionIsAvailable =
    !heartbeat ||
    draft.completionKind !== "ai-evaluated" ||
    selectedAgent?.capabilities.supportsTextOnlyOneShot === true;
  const automationError =
    automationIssue === "time-limit"
      ? t`Use a time limit between 1 and 1440 minutes.`
      : automationIssue === "iterations"
        ? t`Use a run limit between 1 and 100, or leave it empty.`
        : automationIssue === "target" || !heartbeatTargetIsValid
          ? t`Choose an available conversation in this project.`
          : automationIssue === "retry-ceiling"
            ? t`Maximum retry delay must be at least the initial delay.`
            : automationIssue === "retry"
              ? t`Use 2 to 6 attempts and delays between 1 and 3600 seconds.`
              : automationIssue === "completion"
                ? t`Enter a stop condition and a confidence between 0% and 100%.`
                : !completionIsAvailable
                  ? t`This agent cannot run completion checks. Choose another agent or remove the stop condition.`
                  : scheduleDraftEndsTooSoon(draft)
                    ? t`Choose an end date after the next run.`
                    : shell && draft.command.trim() && !scheduleDraftCommandIsValid(draft)
                      ? t`Enter a command of up to 8,000 characters.`
                      : "";
  const weekdayNames = weekdayShortNames(i18n.locale);
  const timeFormatter = new Intl.DateTimeFormat(i18n.locale, {
    hour: "numeric",
    minute: "2-digit",
  });
  const timeOptions = Array.from({ length: 96 }, (_, index) => {
    const hour = Math.floor(index / 4);
    const minute = (index % 4) * 15;
    const id = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    return { id, label: timeFormatter.format(new Date(2026, 0, 1, hour, minute)) };
  });
  const hourlyOptions = [0, 15, 30, 45].map((minute) => ({
    id: `00:${String(minute).padStart(2, "0")}`,
    label: minute === 0 ? t`On the hour` : t`${minute} minutes past the hour`,
  }));
  const timeZoneOptions = [
    ...new Set([
      draft.timeZone ?? deviceTimeZone(),
      deviceTimeZone(),
      "UTC",
      ...(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : []),
    ]),
  ]
    .filter((timeZone) => draft.repeatMode !== "cron" || timeZone !== DEVICE_LOCAL_TIME_ZONE)
    .map((timeZone) => ({
      id: timeZone,
      label:
        timeZone === DEVICE_LOCAL_TIME_ZONE ? t`Desktop local time` : timeZone.replaceAll("_", " "),
    }));
  const { nextRunAt, nextRunIsDesktopCalculated, recurrenceIsValid } = scheduleDraftPreview(draft);
  const dateTimeFormatter = new Intl.DateTimeFormat(i18n.locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });

  function set(next: Partial<ScheduleDraft>) {
    props.onChange({ ...draft, ...next });
  }

  const presentedSelectedAgent = selectedAgent
    ? {
        ...selectedAgent,
        capabilities: capabilitiesForPresentation(selectedAgent.capabilities, PRESENTATION_MODE),
      }
    : undefined;
  const providers = buildProviderModelMenuProviders(props.agents, {
    presentationMode: PRESENTATION_MODE,
    visibleModelSelection: {
      agentKind: draft.agentKind,
      model: draft.model,
      presentationMode: PRESENTATION_MODE,
    },
  });
  const modelPickerControls = presentedSelectedAgent
    ? buildModelPickerControls({
        providers,
        selectedAgentKind: draft.agentKind,
        model: draft.model,
        ...(draft.effort ? { effort: draft.effort } : {}),
        fast: draft.fast,
        capabilities: presentedSelectedAgent.capabilities,
        presentationMode: PRESENTATION_MODE,
        includeFastToggle: true,
        onProviderModelChange: (nextSelection) => {
          const nextAgent = props.agents.find(
            (candidate) => candidate.kind === nextSelection.agentKind,
          );
          if (!nextAgent) return;
          const presented = {
            ...nextAgent,
            capabilities: capabilitiesForPresentation(nextAgent.capabilities, PRESENTATION_MODE),
          };
          const caps = presented.capabilities;
          const model = nextSelection.model;
          set({
            agentKind: nextSelection.agentKind,
            model,
            effort: resolveReasoningSelection(caps, model, draft.effort),
            fast: resolveFastValue(presented, model, draft.fast),
            ...(nextSelection.agentKind !== draft.agentKind ? { heartbeatTargetThreadId: "" } : {}),
          });
        },
        onConfigPatch: (patch) => {
          const next: Partial<ScheduleDraft> = {};
          if (patch.effort !== undefined) next.effort = patch.effort;
          if (patch.fast !== undefined) next.fast = patch.fast;
          if (Object.keys(next).length > 0) set(next);
        },
      })
    : [];

  const canSave =
    scheduleDraftIsValid(draft, recurrenceIsValid) &&
    heartbeatTargetIsValid &&
    completionIsAvailable;
  const isBlank =
    !draft.id && !shell && draft.name === "" && draft.prompt === "" && props.agents.length > 0;

  return (
    <article className="@container space-y-6">
      <PaneHeader
        title={draft.id ? t`Edit automation` : t`New automation`}
        actions={
          <>
            <Button
              size="sm"
              variant="ghost"
              className="text-muted"
              isDisabled={props.busy}
              onPress={props.onClose}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              size="sm"
              variant="tertiary"
              className="text-foreground"
              isPending={props.busy}
              isDisabled={!canSave}
              onPress={props.onSave}
            >
              {draft.id ? <Trans>Save changes</Trans> : <Trans>Create automation</Trans>}
            </Button>
          </>
        }
      />
      <div className="grid gap-x-10 gap-y-6 @4xl:grid-cols-[minmax(0,1fr)_minmax(26rem,30rem)]">
        <div className="min-w-0 space-y-6">
          <TextField value={draft.name} onChange={(name) => set({ name })}>
            <Label>
              <Trans>Name</Trans>
            </Label>
            <Input placeholder={t`Daily brief`} />
          </TextField>

          {props.supportsOptions ? (
            <ActionTabs
              value={draft.action}
              onChange={(action) =>
                props.onChange(scheduleDraftWithAction(draft, action, props.agents[0]))
              }
            />
          ) : null}

          {shell ? (
            <TextField value={draft.command} onChange={(command) => set({ command })}>
              <Label>
                <Trans>Command</Trans>
              </Label>
              <TextArea
                rows={8}
                className="font-mono"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                placeholder="bun run test"
              />
              <p className="text-xs text-muted">
                <Trans>Runs in the project folder without asking for approval.</Trans>
              </p>
            </TextField>
          ) : (
            <TextField value={draft.prompt} onChange={(prompt) => set({ prompt })}>
              <Label>
                <Trans>Instructions</Trans>
              </Label>
              <TextArea rows={8} placeholder={t`Describe what the agent should do`} />
            </TextField>
          )}

          {isBlank ? <PresetCards presets={props.presets} onSelect={props.onChange} /> : null}
        </div>
        <div className="min-w-0 space-y-6">
          <FieldRow
            label={<Trans>Active</Trans>}
            description={<Trans>Run automatically at the times below.</Trans>}
          >
            <ToggleSwitch
              aria-label={t`Active`}
              isSelected={draft.enabled}
              onChange={(enabled) => set({ enabled })}
            />
          </FieldRow>

          <FieldRow
            label={<Trans>Project</Trans>}
            description={shell ? null : <Trans>Where the run's conversation is created.</Trans>}
          >
            <Select
              aria-label={t`Project`}
              className={controlWidth}
              options={projectSelectOptions}
              value={draft.projectId ?? HOME_PROJECT_ID}
              onChange={(value) => {
                const projectId = value === HOME_PROJECT_ID ? null : value;
                set({
                  projectId,
                  heartbeatTargetThreadId: "",
                });
              }}
            />
          </FieldRow>

          {shell ? null : (
            <div>
              <p className="text-sm font-medium text-foreground">
                <Trans>Agent</Trans>
              </p>
              {/* The composer toolbar insets its controls; pull them back to the form edge. */}
              <div className="-ml-4">
                {modelPickerControls.length > 0 ? (
                  <ThreadComposer
                    compact
                    toolbarOnly
                    hideSubmitButton
                    controls={modelPickerControls}
                    placeholder=""
                    prompt=""
                    submitDisabled
                    submitLabel=""
                    onPromptChange={() => undefined}
                    onSubmit={() => undefined}
                  />
                ) : null}
              </div>
            </div>
          )}

          <EditorSection title={<Trans>Frequency</Trans>}>
            <FieldRow label={<Trans>Repeat</Trans>}>
              <Select
                aria-label={t`Repeat`}
                className={controlWidth}
                options={[
                  { id: "hourly", label: t`Hourly` },
                  { id: "interval", label: t`Interval` },
                  { id: "daily", label: t`Daily` },
                  { id: "weekdays", label: t`Weekdays` },
                  { id: "weekly", label: t`Weekly` },
                  { id: "custom", label: t`Custom` },
                  { id: "cron", label: t`Cron` },
                  { id: "once", label: t`One time` },
                ]}
                value={draft.repeatMode}
                onChange={(repeatMode) => set({ repeatMode: repeatMode as RepeatMode })}
              />
            </FieldRow>
            {draft.repeatMode === "weekly" || draft.repeatMode === "custom" ? (
              <FieldRow label={<Trans>On</Trans>}>
                <div className="flex flex-wrap justify-end gap-1">
                  {weekdayNames.map((label, day) => {
                    const selected = draft.days.includes(day);
                    return (
                      <Button
                        key={day}
                        size="sm"
                        className="min-w-11"
                        variant={selected ? "secondary" : "tertiary"}
                        aria-pressed={selected}
                        onPress={() => {
                          const days =
                            draft.repeatMode === "weekly"
                              ? [day]
                              : selected
                                ? draft.days.filter((value) => value !== day)
                                : [...draft.days, day].sort((left, right) => left - right);
                          set({ days });
                        }}
                      >
                        {label}
                      </Button>
                    );
                  })}
                </div>
              </FieldRow>
            ) : null}
            {draft.repeatMode === "once" ? (
              <FieldRow label={<Trans>Run at</Trans>}>
                <TextField
                  aria-label={t`Run at`}
                  className={controlWidth}
                  type="datetime-local"
                  value={draft.runAt}
                  onChange={(runAt) => set({ runAt })}
                >
                  <Input />
                </TextField>
              </FieldRow>
            ) : draft.repeatMode === "interval" ? (
              <FieldRow label={<Trans>Every</Trans>}>
                <div className={`${controlWidth} flex items-center gap-2`}>
                  <TextField
                    aria-label={t`Interval amount`}
                    className="min-w-0 flex-1"
                    type="number"
                    value={draft.intervalEvery}
                    onChange={(intervalEvery) => set({ intervalEvery })}
                  >
                    <Input min="1" max="999" />
                  </TextField>
                  <Select
                    aria-label={t`Interval unit`}
                    className="w-32 shrink-0"
                    options={[
                      { id: "minutes", label: t`Minutes` },
                      { id: "hours", label: t`Hours` },
                      { id: "days", label: t`Days` },
                    ]}
                    value={draft.intervalUnit}
                    onChange={(intervalUnit) => set({ intervalUnit: intervalUnit as IntervalUnit })}
                  />
                </div>
              </FieldRow>
            ) : draft.repeatMode === "cron" ? (
              <FieldRow
                label={<Trans>Cron expression</Trans>}
                description={<Trans>Minute, hour, day of month, month, and weekday.</Trans>}
              >
                <TextField
                  aria-label={t`Cron expression`}
                  className={controlWidth}
                  value={draft.cronExpression}
                  onChange={(cronExpression) => set({ cronExpression })}
                >
                  <Input className="font-mono" maxLength={120} placeholder={t`0 9 * * 1-5`} />
                </TextField>
              </FieldRow>
            ) : (
              <FieldRow
                label={draft.repeatMode === "hourly" ? <Trans>At</Trans> : <Trans>Time</Trans>}
              >
                <Select
                  aria-label={draft.repeatMode === "hourly" ? t`Minute` : t`Time`}
                  className={controlWidth}
                  options={draft.repeatMode === "hourly" ? hourlyOptions : timeOptions}
                  value={draft.time}
                  onChange={(time) => set({ time })}
                />
              </FieldRow>
            )}
            {draft.repeatMode === "daily" ||
            draft.repeatMode === "weekdays" ||
            draft.repeatMode === "weekly" ||
            draft.repeatMode === "custom" ||
            draft.repeatMode === "cron" ? (
              <FieldRow label={<Trans>Time zone</Trans>}>
                <Select
                  aria-label={t`Time zone`}
                  className={controlWidth}
                  popoverProps={{ className: SCHEDULE_CONTROL_WIDTH }}
                  options={timeZoneOptions}
                  value={
                    draft.repeatMode === "cron" && draft.timeZone === DEVICE_LOCAL_TIME_ZONE
                      ? deviceTimeZone()
                      : draft.timeZone
                  }
                  onChange={(timeZone) => set({ timeZone })}
                />
              </FieldRow>
            ) : null}
            {props.supportsOptions && draft.repeatMode !== "once" ? (
              <EndDateRow value={draft.endsOn} onChange={(endsOn) => set({ endsOn })} />
            ) : null}
            <FieldRow label={<Trans>Next run</Trans>}>
              <p
                className={`max-w-[280px] text-right text-xs ${recurrenceIsValid ? "text-muted" : "text-danger"}`}
              >
                {nextRunAt
                  ? dateTimeFormatter.format(new Date(nextRunAt))
                  : nextRunIsDesktopCalculated
                    ? t`Calculated on desktop after saving`
                    : recurrenceIsValid
                      ? t`No upcoming run`
                      : t`Enter a valid schedule`}
              </p>
            </FieldRow>
          </EditorSection>

          <ScheduleExecutionSection draft={draft} threads={threads} onChange={set} />
          <p aria-live="polite" className="min-h-5 text-xs text-danger">
            {automationError}
          </p>
        </div>
      </div>
    </article>
  );
}
