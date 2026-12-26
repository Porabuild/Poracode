export function draftLayoutClasses(input: {
  paneAlign?: "left" | "center" | "right" | undefined;
  quickComposer?: boolean | undefined;
  compact?: boolean | undefined;
  hideHero?: boolean | undefined;
  chatOnly?: boolean | undefined;
  newsLineEnabled: boolean;
  sharedSettingsHydrated: boolean;
  compactLayout: boolean;
}) {
  const alignClass =
    input.paneAlign === "right" ? "ml-auto" : input.paneAlign === "left" ? "mr-auto" : "mx-auto";
  const paddingClass = "px-2";
  const compactComposer = input.compact || input.quickComposer;
  // The quick-composer surface renders width-hugging chrome-free, so it opts out
  // of the full-height sizing, max-widths, and padding the standard/compact views use.
  const rootSizeClass = input.quickComposer ? "w-full" : "h-full min-h-0";
  const bodySizeClass = input.quickComposer
    ? "w-full"
    : "h-full min-h-0 w-full max-w-[var(--poracode-chat-shell-max-width,1040px)]";
  const bodyPaddingClass = input.quickComposer
    ? ""
    : `${paddingClass} px-3 pb-2 ${input.compact ? "" : "pt-2"}`;
  const blockMaxWidthClass = input.quickComposer
    ? ""
    : input.hideHero
      ? "max-w-[var(--poracode-chat-max-width,920px)]"
      : "max-w-[720px]";
  // Wait for authoritative settings so an opted-out user never mounts (or fetches
  // for) the line on defaults, and leave compact layouts to the composer alone.
  const showNewsLine =
    input.newsLineEnabled &&
    input.sharedSettingsHydrated &&
    !input.compactLayout &&
    !input.chatOnly;
  return {
    alignClass,
    compactComposer: compactComposer ?? false,
    rootSizeClass,
    bodySizeClass,
    bodyPaddingClass,
    blockMaxWidthClass,
    showNewsLine,
  };
}
