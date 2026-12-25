import type { ReactNode } from "react";
import { Button } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { ArrowLeft } from "lucide-react";

/** Title row of the right-hand pane, shared by the detail, result and editor views. */
export function PaneHeader(props: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  onBack?: (() => void) | undefined;
}) {
  const { t } = useLingui();
  return (
    <header className="flex flex-wrap items-start gap-x-4 gap-y-3">
      {props.onBack ? (
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          aria-label={t`Back`}
          className="-ml-1 text-muted hover:text-foreground"
          onPress={props.onBack}
        >
          <ArrowLeft className="size-4" />
        </Button>
      ) : null}
      <div className="min-w-0 flex-1 basis-60 space-y-1">
        <h1 className="text-xl font-semibold leading-snug text-foreground [overflow-wrap:anywhere]">
          {props.title}
        </h1>
        {props.subtitle ? <p className="text-sm text-muted">{props.subtitle}</p> : null}
      </div>
      {props.actions ? (
        <div className="flex flex-wrap items-center gap-2">{props.actions}</div>
      ) : null}
    </header>
  );
}

export function PaneSection(props: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-semibold text-foreground">{props.title}</h2>
      {props.children}
    </section>
  );
}
