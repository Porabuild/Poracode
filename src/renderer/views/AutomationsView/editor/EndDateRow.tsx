import { TextField } from "@heroui/react";
import { Input } from "@/renderer/components/common/Input";
import { Trans, useLingui } from "@lingui/react/macro";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { Select } from "@/renderer/components/common";
import { defaultScheduleEndDay } from "../model/scheduleDraft";
import { ScheduleFormRow, SCHEDULE_CONTROL_WIDTH } from "./ScheduleFormRow";

/** The last day an automation may run; an empty value means it never ends. */
export function EndDateRow(props: { value: string; onChange: (endsOn: string) => void }) {
  const { t } = useLingui();
  const controlWidth = useCompactLayout() ? "w-full" : SCHEDULE_CONTROL_WIDTH;
  return (
    <ScheduleFormRow label={<Trans>Ends</Trans>}>
      <div className={`${controlWidth} space-y-2`}>
        <Select
          aria-label={t`Ends`}
          className="w-full"
          options={[
            { id: "never", label: t`Never` },
            { id: "date", label: t`After a date` },
          ]}
          value={props.value ? "date" : "never"}
          onChange={(mode) => props.onChange(mode === "date" ? defaultScheduleEndDay() : "")}
        />
        {props.value ? (
          <TextField
            aria-label={t`Last day`}
            className="w-full"
            type="date"
            value={props.value}
            // A date being retyped reads as empty, which would mean no end.
            onChange={(endsOn) => endsOn && props.onChange(endsOn)}
          >
            <Input max="9999-12-31" />
          </TextField>
        ) : null}
      </div>
    </ScheduleFormRow>
  );
}
