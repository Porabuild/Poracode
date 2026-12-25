import { useLingui } from "@lingui/react/macro";
import type { AgentStatus, ScheduledTask } from "@/shared/contracts";
import { schedulePresetDraft, type ScheduleDraft } from "../model/scheduleDraft";

export interface AutomationPreset {
  id: string;
  title: string;
  description: string;
  draft: ScheduleDraft;
}

/** Starting points that no existing automation already uses by name. */
export function useAutomationPresets(
  agent: AgentStatus | undefined,
  tasks: readonly ScheduledTask[],
): AutomationPreset[] {
  const { t } = useLingui();
  const presets = [
    {
      id: "daily-brief",
      title: t`Daily brief`,
      description: t`Start each day with priorities and next steps.`,
      prompt: t`Review my recent work and summarize today's priorities and next steps.`,
      timing: { repeatMode: "weekdays", days: [1, 2, 3, 4, 5], time: "08:00" },
    },
    {
      id: "weekly-review",
      title: t`Weekly review`,
      description: t`Wrap up progress, open items, and risks.`,
      prompt: t`Summarize this week's progress, unfinished work, and the most important risks for next week.`,
      timing: { repeatMode: "weekly", days: [5], time: "16:00" },
    },
    {
      id: "keep-on-track",
      title: t`Keep me on track`,
      description: t`Get a quick check-in during the workday.`,
      prompt: t`Check my recent progress and give me one focused recommendation for what to do next.`,
      timing: { repeatMode: "daily", days: [0, 1, 2, 3, 4, 5, 6], time: "13:00" },
    },
  ] as const;
  return presets
    .filter((preset) => !tasks.some((task) => task.name === preset.title))
    .map(({ id, title, description, prompt, timing }) => ({
      id,
      title,
      description,
      draft: schedulePresetDraft(agent, {
        name: title,
        prompt,
        ...timing,
        days: [...timing.days],
      }),
    }));
}
