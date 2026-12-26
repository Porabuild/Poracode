import { type ReactNode, useState } from "react";
import { Button, Checkbox, Description, Label, TextField } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChevronDown, GitBranch, Play } from "lucide-react";
import type { GitHubActionsWorkflow, GitHubActionsWorkflowDefinition } from "@/shared/contracts";
import { BranchSelector, Select } from "@/renderer/components/common";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { Input } from "@/renderer/components/common/Input";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import {
  ResponsiveMenuSurface,
  useResponsiveMenu,
} from "@/renderer/components/common/ResponsiveMenuSurface";

type InputValues = Record<string, string | boolean>;

function defaultInputValues(definition: GitHubActionsWorkflowDefinition): InputValues {
  return Object.fromEntries(
    definition.inputs.map((input) => {
      const defaultValue = input.defaultValue;
      return [
        input.name,
        typeof defaultValue === "number"
          ? String(defaultValue)
          : (defaultValue ?? (input.type === "boolean" ? false : "")),
      ];
    }),
  );
}

function stringInputValue(values: InputValues, name: string): string {
  const value = values[name];
  return typeof value === "string" ? value : "";
}

export function buildWorkflowDispatchInputs(
  definition: GitHubActionsWorkflowDefinition,
  values: InputValues,
): { inputs: Record<string, string>; missing: string[] } {
  const inputs: Record<string, string> = {};
  const missing: string[] = [];
  for (const input of definition.inputs) {
    const value = values[input.name];
    const serialized = typeof value === "boolean" ? String(value) : (value ?? "").trim();
    if (input.required && serialized === "") missing.push(input.name);
    if (serialized !== "" || input.type === "boolean") inputs[input.name] = serialized;
  }
  return { inputs, missing };
}

export function GitHubActionsDispatchPopover(props: {
  workflow: GitHubActionsWorkflow;
  definition: GitHubActionsWorkflowDefinition | null;
  projectId: string;
  isOpen: boolean;
  isDefinitionLoading: boolean;
  definitionError: string | null;
  isPending: boolean;
  trigger?: ReactNode;
  onOpenChange: (open: boolean) => void;
  onRefChange: (ref: string) => void;
  onRun: (ref: string, inputs: Record<string, string>) => Promise<boolean>;
}) {
  const { t } = useLingui();
  const { mobile } = useResponsiveMenu();
  const [ref, setRef] = useState(props.definition?.ref ?? "");
  const [values, setValues] = useState<InputValues>(() =>
    props.definition ? defaultInputValues(props.definition) : {},
  );
  const [missing, setMissing] = useState<string[]>([]);

  // Reset the form to the newly selected workflow's defaults during render
  // rather than in an effect, so opening the popover for another workflow
  // never paints one frame with the previous workflow's inputs.
  const [prevDefinition, setPrevDefinition] = useState(props.definition);
  const [defaultBranch, setDefaultBranch] = useState(props.definition?.defaultBranch);
  if (prevDefinition !== props.definition) {
    setPrevDefinition(props.definition);
    setMissing([]);
    // Without a definition the chosen branch stays, so another one can be picked.
    if (props.definition) {
      setRef(props.definition.ref);
      setDefaultBranch(props.definition.defaultBranch);
      setValues(defaultInputValues(props.definition));
    } else {
      setValues({});
    }
  }

  async function runWorkflow() {
    if (!props.definition) return;
    const result = buildWorkflowDispatchInputs(props.definition, values);
    setMissing(result.missing);
    if (result.missing.length > 0) return;
    if (await props.onRun(ref, result.inputs)) props.onOpenChange(false);
  }

  const trigger =
    props.trigger !== undefined ? (
      props.trigger
    ) : (
      <Button
        size="sm"
        variant="tertiary"
        {...(mobile ? { onPress: () => props.onOpenChange(true) } : {})}
      >
        <Play className="size-3.5" />
        <Trans>Run workflow</Trans>
      </Button>
    );

  return (
    <ResponsiveMenuSurface
      isOpen={props.isOpen}
      onOpenChange={props.onOpenChange}
      label={t`Run ${props.workflow.name}`}
      trigger={trigger}
      placement="bottom end"
      contentClassName="w-[min(420px,calc(100vw-2rem))] p-0"
      dialogClassName="overflow-hidden !p-0"
      sheetClassName="max-h-[min(720px,85dvh)]"
    >
      {!mobile ? (
        <div className="border-b border-[var(--hairline)] px-4 py-3">
          <p className="text-sm font-semibold text-foreground">{t`Run ${props.workflow.name}`}</p>
          {defaultBranch !== undefined ? (
            <p className="mt-1 text-xs text-muted">
              <Trans>Use workflow from</Trans>
            </p>
          ) : null}
        </div>
      ) : null}
      <div
        className={`${mobile ? "min-h-0 flex-1" : "max-h-[min(520px,70vh)]"} space-y-4 overflow-y-auto px-4 py-4`}
      >
        {mobile && defaultBranch !== undefined ? (
          <p className="text-xs text-muted">
            <Trans>Use workflow from</Trans>
          </p>
        ) : null}
        {defaultBranch !== undefined ? (
          <BranchSelector
            projectId={props.projectId}
            currentBranch={defaultBranch}
            value={ref}
            selectionOnly
            hideWorktreeToggle
            popoverPlacement="bottom"
            className="w-full"
            trigger={
              <Button
                fullWidth
                variant="secondary"
                className="justify-start px-3"
                aria-label={t`Branch or tag`}
              >
                <GitBranch className="size-3.5 text-muted" />
                <span className="min-w-0 flex-1 truncate text-left">{ref}</span>
                <ChevronDown className="size-3.5 text-muted" />
              </Button>
            }
            onSelect={({ branch }) => {
              setRef(branch);
              props.onRefChange(branch);
            }}
          />
        ) : null}
        {props.isDefinitionLoading ? (
          <div className="flex items-center gap-2 py-5 text-xs text-muted">
            <PixelLoader size="sm" aria-hidden />
            <Trans>Loading workflow inputs</Trans>
          </div>
        ) : !props.definition ? (
          <InlineAlert tone="danger" density="compact" className="text-xs">
            {props.definitionError ?? <Trans>Could not load the workflow inputs.</Trans>}
          </InlineAlert>
        ) : !props.definition.dispatchable ? (
          <InlineAlert tone="warning" density="compact" className="text-xs">
            <Trans>This workflow cannot be started manually.</Trans>
          </InlineAlert>
        ) : (
          <>
            {props.definition.inputs.map((input) =>
              input.type === "boolean" ? (
                <Checkbox
                  key={input.name}
                  isSelected={values[input.name] === true}
                  onChange={(selected) =>
                    setValues((current) => ({ ...current, [input.name]: selected }))
                  }
                >
                  <Checkbox.Content className="items-start">
                    <Checkbox.Control className="mt-0.5 border border-[var(--hairline-strong)] bg-surface-secondary shadow-none">
                      <Checkbox.Indicator />
                    </Checkbox.Control>
                    <span>
                      <span className="block text-xs font-medium text-foreground">
                        {input.description || input.name}
                      </span>
                      {input.description ? (
                        <span className="mt-0.5 block font-mono text-[11px] text-muted">
                          {input.name}
                        </span>
                      ) : null}
                    </span>
                  </Checkbox.Content>
                </Checkbox>
              ) : input.type === "choice" && input.options.length > 0 ? (
                <div key={input.name} className="space-y-1">
                  <Label className="text-xs font-medium text-foreground">
                    {input.description || input.name}
                  </Label>
                  <Select
                    aria-label={input.description || input.name}
                    options={input.options.map((option) => ({ id: option, label: option }))}
                    value={stringInputValue(values, input.name)}
                    onChange={(value) =>
                      setValues((current) => ({ ...current, [input.name]: value }))
                    }
                  />
                  {input.description ? (
                    <p className="font-mono text-[11px] text-muted">{input.name}</p>
                  ) : null}
                </div>
              ) : (
                <TextField
                  key={input.name}
                  value={stringInputValue(values, input.name)}
                  isRequired={input.required}
                  isInvalid={missing.includes(input.name)}
                  type={input.type === "number" ? "number" : "text"}
                  onChange={(value) =>
                    setValues((current) => ({ ...current, [input.name]: value }))
                  }
                >
                  <Label>{input.description || input.name}</Label>
                  <Input />
                  {input.description ? <Description>{input.name}</Description> : null}
                </TextField>
              ),
            )}
          </>
        )}
        {missing.length > 0 ? (
          <p className="text-xs text-danger">
            <Trans>Fill in all required workflow inputs.</Trans>
          </p>
        ) : null}
      </div>
      <div className="flex justify-end gap-2 border-t border-[var(--hairline)] px-4 py-3">
        {!mobile ? (
          <Button
            size="sm"
            variant="ghost"
            isDisabled={props.isPending}
            onPress={() => props.onOpenChange(false)}
          >
            <Trans>Cancel</Trans>
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="tertiary"
          isPending={props.isPending}
          isDisabled={props.isDefinitionLoading || !props.definition?.dispatchable}
          onPress={() => void runWorkflow()}
        >
          {({ isPending }) => (
            <>
              {isPending ? <PixelLoader size="sm" aria-hidden /> : <Play className="size-3.5" />}
              <Trans>Run</Trans>
            </>
          )}
        </Button>
      </div>
    </ResponsiveMenuSurface>
  );
}
