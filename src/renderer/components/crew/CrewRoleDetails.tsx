import { useState } from "react";
import { useLingui } from "@lingui/react/macro";
import { LayoutTemplate, Plus, Trash2, X } from "lucide-react";
import { Button } from "@/renderer/components/common/Button";
import { Input } from "@/renderer/components/common/Input";
import { OptionMenu } from "@/renderer/components/common/OptionMenu";
import { ToggleSwitch } from "@/renderer/components/common/ToggleSwitch";
import { ProviderModelMenu } from "@/renderer/components/common/ProviderModelMenu/ProviderModelMenu";
import { ThreadDockIconButton } from "@/renderer/components/thread/ThreadDockUI";
import { MAX_CREW_ROLE_PARALLEL, type CrewRole } from "@/shared/crew";
import type { CrewRosterModel } from "./crewComposerModel";

const MAX_FALLBACKS = 3;
const PARALLEL_OPTIONS = Array.from({ length: MAX_CREW_ROLE_PARALLEL }, (_, index) =>
  String(index + 1),
);

/**
 * DETAILED settings for a helper role, expanded inline under its roster row.
 * Quick model/reasoning/Fast edits stay on the row itself; this panel owns the
 * role-level fields plus (in settings) the fallback chain.
 */
export function CrewRoleDetails(props: {
  model: CrewRosterModel;
  role: CrewRole;
  canRemove: boolean;
  onRoleChange: (patch: {
    id?: string;
    label?: string;
    brief?: string | undefined;
    noEdits?: true | undefined;
    parallel?: number;
    fallbacks?: CrewRole["fallbacks"];
  }) => void;
  onRemoveRole: () => void;
}) {
  const { t } = useLingui();
  const { model, role } = props;
  const fallbacks = role.fallbacks ?? [];
  // The roster's live-thread binding is re-normalized on every render, which
  // trims a trailing space. A local buffer keeps the text exactly as typed
  // while the field is focused; blur snaps back to the persisted value.
  const [labelDraft, setLabelDraft] = useState<string | null>(null);
  const [briefDraft, setBriefDraft] = useState<string | null>(null);
  const usedTemplateIds = new Set(
    model.binding.roles
      .filter((candidate) => candidate.id !== role.id)
      .map((candidate) => candidate.id),
  );
  const roleTemplates = model.roleTemplates.filter((template) => !usedTemplateIds.has(template.id));
  const templateOptions = roleTemplates.map((template) => ({
    id: template.id,
    label: template.label,
    ...(template.brief ? { description: template.brief } : {}),
  }));

  return (
    <div className="ml-6 flex flex-col gap-2 py-1.5">
      <div className="flex items-end gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-[11px] text-muted">{t`Role name`}</span>
          <Input
            aria-label={t`Role name`}
            maxLength={24}
            value={labelDraft ?? role.label}
            onFocus={() => setLabelDraft(role.label)}
            onChange={(event) => {
              setLabelDraft(event.target.value);
              props.onRoleChange({ label: event.target.value });
            }}
            onBlur={() => setLabelDraft(null)}
            onKeyDown={(event) => {
              // The roster is a menu surface; keep Space from being treated as
              // menu activation while a native text field owns the key.
              if (event.key === " ") event.stopPropagation();
            }}
            variant="secondary"
            className="h-7 min-w-0 text-xs"
          />
        </div>
        <div className="shrink-0 pb-0.5">
          <OptionMenu
            value={role.id}
            placeholder={t`Use a predefined role`}
            tooltip={t`Use a predefined role`}
            icon={<LayoutTemplate className="size-3.5" />}
            iconOnly
            options={templateOptions}
            buttonVariant="ghost"
            isDisabled={model.isDisabled || templateOptions.length === 0}
            className="size-7 min-h-7 min-w-7 shrink-0"
            onChange={(templateId) => {
              const template = model.roleTemplates.find((candidate) => candidate.id === templateId);
              if (!template) return;
              // Keep the role's selection, parallel count and fallbacks; only
              // the template identity and its text/read-only flag change.
              props.onRoleChange({
                id: template.id,
                label: template.label,
                brief: template.brief,
                noEdits: template.noEdits,
              });
            }}
          />
        </div>
        <div className="flex shrink-0 flex-col gap-1">
          <span className="text-[11px] text-muted">{t`At once`}</span>
          <OptionMenu
            placeholder={t`At once`}
            value={String(role.parallel ?? 1)}
            options={PARALLEL_OPTIONS}
            isDisabled={model.isDisabled}
            onChange={(parallel) => props.onRoleChange({ parallel: Number(parallel) })}
            className="h-7 min-w-0 px-2 text-xs"
          />
        </div>
        {props.canRemove ? (
          <div className="shrink-0 pb-0.5">
            <ThreadDockIconButton
              danger
              label={t`Remove role`}
              isDisabled={model.isDisabled}
              onPress={props.onRemoveRole}
            >
              <Trash2 className="size-3.5" />
            </ThreadDockIconButton>
          </div>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-[11px] text-muted">{t`When to use`}</span>
        <Input
          aria-label={t`When to use`}
          maxLength={160}
          value={briefDraft ?? role.brief ?? ""}
          onFocus={() => setBriefDraft(role.brief ?? "")}
          onChange={(event) => {
            setBriefDraft(event.target.value);
            props.onRoleChange({ brief: event.target.value });
          }}
          onBlur={() => setBriefDraft(null)}
          onKeyDown={(event) => {
            if (event.key === " ") event.stopPropagation();
          }}
          variant="secondary"
          className="h-7 min-w-0 text-xs"
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs text-foreground">{t`Read-only`}</span>
        <ToggleSwitch
          size="sm"
          aria-label={t`Read-only`}
          isSelected={role.noEdits === true}
          isDisabled={model.isDisabled}
          onChange={(noEdits) =>
            props.onRoleChange(noEdits ? { noEdits: true } : { noEdits: undefined })
          }
        />
      </div>
      {model.showFallbacks ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="text-[11px] text-muted">{t`If this agent is unavailable, try:`}</p>
          {fallbacks.map((fallback, index) => (
            <div
              key={`${fallback.agentKind}:${fallback.model}:${index}`}
              className="flex min-w-0 items-center gap-1"
            >
              <ProviderModelMenu
                triggerAppearance="field"
                providers={
                  model.helperOptions.providersFor?.(fallback) ?? model.helperOptions.providers
                }
                currentAgentKind={fallback.agentKind}
                currentModel={fallback.model}
                {...(fallback.runtimeVariant
                  ? { currentRuntimeVariant: fallback.runtimeVariant }
                  : {})}
                onChange={(next) => {
                  const selection = model.helperOptions.selectionFor(
                    next.agentKind,
                    next.model,
                    next.selectionIntent,
                    next.runtimeVariant,
                  );
                  if (!selection) return;
                  const nextFallbacks = [...fallbacks];
                  nextFallbacks[index] = selection;
                  props.onRoleChange({ fallbacks: nextFallbacks });
                }}
              />
              <ThreadDockIconButton
                compact
                label={t`Remove fallback`}
                onPress={() =>
                  props.onRoleChange({
                    fallbacks: fallbacks.filter((_fallback, itemIndex) => itemIndex !== index),
                  })
                }
              >
                <X className="size-3" />
              </ThreadDockIconButton>
            </div>
          ))}
          {fallbacks.length < MAX_FALLBACKS ? (
            <Button
              size="sm"
              variant="ghost"
              isDisabled={model.isDisabled}
              className="h-7 self-start gap-1.5 px-1.5 text-xs text-muted hover:text-foreground"
              onPress={() => {
                const unavailable = [role.selection, ...fallbacks];
                const provider = model.helperOptions.providers.find(
                  (candidate) =>
                    !unavailable.some(
                      (selection) =>
                        selection.agentKind === candidate.kind &&
                        (!selection.runtimeVariant ||
                          selection.runtimeVariant === candidate.runtimeVariant),
                    ),
                );
                const fallbackModel = provider?.capabilities.models[0];
                const selection = fallbackModel
                  ? model.helperOptions.selectionFor(
                      provider.kind,
                      fallbackModel.id,
                      undefined,
                      provider.runtimeVariant,
                    )
                  : undefined;
                if (selection) {
                  props.onRoleChange({ fallbacks: [...fallbacks, selection] });
                }
              }}
            >
              <Plus className="size-3.5" />
              {t`Add fallback`}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
